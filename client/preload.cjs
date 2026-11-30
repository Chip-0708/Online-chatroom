const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('chat', {
  register: (credentials) => ipcRenderer.invoke('chat:register', credentials),
  login: (credentials) => ipcRenderer.invoke('chat:login', credentials),
  send: (message) => ipcRenderer.invoke('chat:send', message),
  logout: () => ipcRenderer.invoke('chat:logout'),
  onEvent(callback) {
    const listener = (_event, data) => callback(data)
    ipcRenderer.on('chat:event', listener)
    return () => ipcRenderer.removeListener('chat:event', listener)
  },
})
