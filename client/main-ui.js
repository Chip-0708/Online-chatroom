import { createApp } from 'vue'
import App from './App.vue'
import { createWebChat } from './web-chat.js'
import './style.css'

window.chat = createWebChat()
void window.chat.join().catch(() => {})
createApp(App).mount('#app')
