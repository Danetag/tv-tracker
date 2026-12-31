// Electron shell: runs the API server in a utility process (so SQLite work
// never blocks the UI thread) and shows it in a native window.
const { app, BrowserWindow, utilityProcess, Menu, shell, ipcMain, nativeTheme, Notification } = require("electron");
const path = require("path");
const fs = require("fs");

app.setName("TV Tracker");
const isMac = process.platform === "darwin";
// Windows shows notifications only for apps with an AppUserModelId (the installer sets the same one)
if (process.platform === "win32") app.setAppUserModelId("dev.danetag.tvtracker");
nativeTheme.themeSource = "dark";

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const userData = app.getPath("userData");
const BG = "#0E1120";
let win = null;
let server = null;
let serverPort = null;
let quitting = false;

// ---- first run: bring the dev database along ---------------------------------
function migrateLegacyData() {
  const target = path.join(userData, "tv.db");
  if (fs.existsSync(target)) return;
  const legacy = path.join(__dirname, "..", "data", "tv.db");
  if (!fs.existsSync(legacy)) return;
  fs.mkdirSync(userData, { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const src = new DatabaseSync(legacy, { readOnly: true });
  src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`); // consistent snapshot incl. WAL
  src.close();
}

// ---- server -------------------------------------------------------------------
function startServer() {
  return new Promise((resolve, reject) => {
    server = utilityProcess.fork(path.join(__dirname, "..", "server", "index.js"), [], {
      serviceName: "TV Tracker Server",
      env: { ...process.env, TVT_DATA_DIR: userData, PORT: "0", TVT_HOST: "127.0.0.1" },
      stdio: "pipe",
    });
    server.stdout?.on("data", (d) => process.stdout.write(d));
    server.stderr?.on("data", (d) => process.stderr.write(d));
    server.on("message", (m) => {
      if (m?.type === "ready") resolve((serverPort = m.port));
      if (m?.type === "error") reject(new Error(m.message));
      if (m?.type === "putio-ready") putioReady(m.episodes);
    });
    server.on("exit", (code) => {
      server = null;
      if (quitting) return;
      if (serverPort == null) return reject(new Error(`Server exited (${code})`));
      // crashed while running: restart and reload the window on the new port
      startServer().then(() => win?.loadURL(appUrl())).catch(() => {});
    });
  });
}

const appUrl = (hash = "") => `http://127.0.0.1:${serverPort}/${hash}`;

// ---- window state ----------------------------------------------------------------
const stateFile = path.join(userData, "window-state.json");
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return { width: 1320, height: 860 };
  }
}
function saveState() {
  if (!win || win.isDestroyed()) return;
  const b = win.getNormalBounds();
  fs.writeFileSync(stateFile, JSON.stringify({ ...b, maximized: win.isMaximized() }));
}

function createWindow() {
  const st = loadState();
  win = new BrowserWindow({
    x: st.x,
    y: st.y,
    width: st.width,
    height: st.height,
    minWidth: 880,
    minHeight: 560,
    show: false,
    title: "TV Tracker",
    backgroundColor: BG,
    // macOS: content runs under the traffic lights. Windows and Linux keep the native
    // title bar (dark, from nativeTheme) and hide the menu bar until Alt is pressed.
    ...(isMac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 20 } } : { autoHideMenuBar: true }),
    icon: path.join(__dirname, "..", "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: true,
    },
  });
  if (st.maximized) win.maximize();
  win.once("ready-to-show", () => win.show());

  // links to anywhere but our own server open in the default browser
  const isInternal = (url) => url.startsWith(`http://127.0.0.1:${serverPort}/`);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!isInternal(url)) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });

  let saveTimer;
  const queueSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveState, 400);
  };
  win.on("resize", queueSave);
  win.on("move", queueSave);
  win.on("close", saveState);
  win.on("closed", () => (win = null));

  win.loadURL(appUrl());
}

function go(hash) {
  if (!win) createWindow();
  win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`).catch(() => {});
  win.show();
}

// Feedback goes to GitHub forms, prefilled with the version and OS only
const REPO = "https://github.com/Danetag/tv-tracker";
function feedbackUrl(kind) {
  if (kind === "waitlist") return `${REPO}/discussions/7`;
  if (kind === "idea") return `${REPO}/issues/new?template=feature_request.yml`;
  const os = { darwin: "macOS", win32: "Windows", linux: "Linux" }[process.platform] || process.platform;
  const q = new URLSearchParams({ template: "bug_report.yml", version: app.getVersion(), os: `${os} ${process.getSystemVersion?.() || ""} (${process.arch})`.trim() });
  return `${REPO}/issues/new?${q}`;
}

function buildMenu() {
  const template = [
    ...(isMac
      ? [{
          label: "TV Tracker",
          submenu: [
            { role: "about" },
            { type: "separator" },
            { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => go("#settings") },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        }]
      : []),
    {
      label: "File",
      submenu: [
        { label: "Refresh From TMDB", accelerator: "CmdOrCtrl+Shift+R",
          click: () => win?.webContents.executeJavaScript("window.tvt?.syncNow()").catch(() => {}) },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Up Next", accelerator: "CmdOrCtrl+1", click: () => go("#up-next") },
        { label: "Calendar", accelerator: "CmdOrCtrl+2", click: () => go("#calendar") },
        { label: "My Shows", accelerator: "CmdOrCtrl+3", click: () => go("#shows") },
        { label: "Explore", accelerator: "CmdOrCtrl+4", click: () => go("#explore") },
        { label: "Stats", accelerator: "CmdOrCtrl+5", click: () => go("#stats") },
        { type: "separator" },
        { label: "Search", accelerator: "CmdOrCtrl+K",
          click: () => win?.webContents.executeJavaScript("window.tvt?.focusSearch()").catch(() => {}) },
        { label: "Back", accelerator: "CmdOrCtrl+[", click: () => win?.webContents.navigationHistory.goBack() },
        { label: "Forward", accelerator: "CmdOrCtrl+]", click: () => win?.webContents.navigationHistory.goForward() },
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Report a Bug…", click: () => shell.openExternal(feedbackUrl("bug")) },
        { label: "Suggest a Feature…", click: () => shell.openExternal(feedbackUrl("idea")) },
        { label: "Phone App: Vote for It…", click: () => shell.openExternal(feedbackUrl("waitlist")) },
        { type: "separator" },
        { label: "TV Tracker on GitHub", click: () => shell.openExternal(REPO) },
        { type: "separator" },
        { label: "TMDB (data source)", click: () => shell.openExternal("https://www.themoviedb.org/") },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- IPC from the page -----------------------------------------------------------
// Only our own window, showing our own local server, may call these; inputs are
// checked and clamped since the page renders remote (TMDB) data.
const fromApp = (e) => {
  try { return !!win && e.sender === win.webContents && new URL(e.senderFrame.url).origin === new URL(appUrl()).origin; }
  catch { return false; }
};
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
ipcMain.on("badge", (e, n) => {
  if (!fromApp(e)) return;
  const count = Math.max(0, Math.min(9999, Math.floor(Number(n)) || 0));
  if (isMac) app.dock?.setBadge(count ? String(count) : "");
  else app.setBadgeCount(count);
});
function notify(msg) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: text(msg.title, 120), body: text(msg.body, 400), silent: false });
  const hash = text(msg.hash, 200);
  if (/^#[\w/%-]*$/.test(hash)) n.on("click", () => go(hash));
  n.show();
}
ipcMain.on("notify", (e, msg) => {
  if (fromApp(e) && msg && typeof msg === "object") notify(msg);
});
// from the server: the next episode of something you're watching arrived on put.io
function putioReady(list) {
  const name = (e) => `${e.show_name} S${String(e.season_number).padStart(2, "0")}E${String(e.episode_number).padStart(2, "0")}`;
  if (list.length === 1) return notify({ title: "Ready on put.io", body: name(list[0]), hash: "#up-next" });
  notify({ title: `Ready on put.io: ${list.length} episodes`, body: list.slice(0, 4).map(name).join(", ") + (list.length > 4 ? ` +${list.length - 4} more` : ""), hash: "#up-next" });
}

app.on("second-instance", () => {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(async () => {
  app.setAboutPanelOptions({
    applicationName: "TV Tracker",
    applicationVersion: app.getVersion(),
    credits: "TV data from TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB.",
  });
  if (isMac && !app.isPackaged) app.dock?.setIcon(path.join(__dirname, "..", "build", "icon.png"));
  buildMenu();
  try {
    migrateLegacyData();
    await startServer();
  } catch (e) {
    const { dialog } = require("electron");
    dialog.showErrorBox("TV Tracker couldn't start", String(e.message || e));
    app.quit();
    return;
  }
  createWindow();
});

app.on("activate", () => {
  if (!win && serverPort) createWindow();
});
app.on("window-all-closed", () => {
  if (!isMac) app.quit();
});
app.on("before-quit", () => {
  quitting = true;
  server?.kill();
});
