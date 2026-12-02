const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('chat', {
  register: (credentials) => ipcRenderer.invoke('chat:register', credentials),
  login: (credentials) => ipcRenderer.invoke('chat:login', credentials),
  send: (message) => ipcRenderer.invoke('chat:send', message),
  logout: () => ipcRenderer.invoke('chat:logout'),
  aiCatalog: () => ipcRenderer.invoke('chat:ai:catalog'),
  startAi: (round) => ipcRenderer.invoke('chat:ai:start', round),
  stopAi: (runId) => ipcRenderer.invoke('chat:ai:stop', { runId }),
  onEvent(callback) {
    const listener = (_event, data) => callback(data)
    ipcRenderer.on('chat:event', listener)
    return () => ipcRenderer.removeListener('chat:event', listener)
  },
})
