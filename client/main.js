import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChatClient } from './tcp.js'

const folder = dirname(fileURLToPath(import.meta.url))

async function openChatWindow() {
  const host = process.env.CHAT_HOST ?? '127.0.0.1'
  const port = Number(process.env.CHAT_PORT ?? 7000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('CHAT_PORT 须为 1–65535 的整数。')
  }

  const window = new BrowserWindow({
    title: 'TCP 聊天室 · AI 协作',
    width: 1000,
    height: 700,
    minWidth: 410,
    minHeight: 480,
    backgroundColor: '#f9fafc',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(folder, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  const contents = window.webContents
  const client = createChatClient({
    host,
    port,
    onEvent(event) {
      if (!contents.isDestroyed()) contents.send('chat:event', event)
    },
  })

  for (const action of ['register', 'login', 'send', 'logout', 'ai:catalog', 'ai:start', 'ai:stop']) {
    ipcMain.handle(`chat:${action}`, (event, payload) => {
      if (event.sender !== contents || event.senderFrame !== contents.mainFrame) {
        throw new Error('无效的客户端操作')
      }
      if (action === 'logout') {
        client.disconnect()
        return { ok: true }
      }
      return client.request(action, payload)
    })
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  window.once('closed', () => client.disconnect())
  app.on('window-all-closed', () => app.quit())

  try {
    await window.loadFile(join(folder, '..', 'dist', 'index.html'))
  } catch (error) {
    throw new Error('请先运行 npm run build，再启动客户端。', { cause: error })
  }
}

app.whenReady().then(openChatWindow).catch((error) => {
  console.error(error)
  dialog.showErrorBox('无法启动聊天室', error.message)
  app.quit()
})
