// Renders build/icon.svg to build/icon.png (1024², transparent) with Chromium.
// Usage: npx electron build/render-icon.js
const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");
app.dock?.hide();
app.whenReady().then(async () => {
  const svg = fs.readFileSync(path.join(__dirname, "icon.svg"), "utf8");
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, transparent: true, frame: false,
    webPreferences: { offscreen: true, zoomFactor: 1 } });
  win.webContents.setZoomFactor(1);
  await win.loadURL("data:text/html," + encodeURIComponent(
    `<html><body style="margin:0;background:transparent">${svg}</body></html>`));
  await new Promise((r) => setTimeout(r, 300));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
  const out = img.getSize().width === 1024 ? img : img.resize({ width: 1024, height: 1024, quality: "best" });
  fs.writeFileSync(path.join(__dirname, "icon.png"), out.toPNG());
  for (const s of [16, 32, 64, 128, 256]) fs.writeFileSync(path.join(__dirname, "..", "public", s === 64 ? "favicon.png" : `.tmp${s}.png`), out.resize({ width: s, height: s, quality: "best" }).toPNG());
  app.quit();
});
