const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("native", {
  platform: process.platform,
  setBadge: (n) => ipcRenderer.send("badge", Number(n) || 0),
  notify: (title, body, hash) => ipcRenderer.send("notify", { title, body, hash }),
});
