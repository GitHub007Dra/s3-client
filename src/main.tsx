import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { restoreTransfers } from './renderer/services/restoreTransfers'
import { StorageService } from './renderer/services/storageService'
import { store } from './renderer/store'
import { setItems } from './renderer/store/slices/connectionsSlice'

const root = createRoot(document.getElementById('root')!)

function render(warning?: string) {
  root.render(
    <StrictMode>
      {warning && (
        <div role="alert" style={{
          flex: '0 0 auto', background: '#fff3cd', color: '#664d03', fontSize: 13, padding: '8px 20px',
        }}>
          {warning}
        </div>
      )}
      <div key="app" style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
        <App />
      </div>
    </StrictMode>,
  )
}

async function start() {
  const session = await StorageService.openConnections(window.credentialsStore)
  store.dispatch(setItems(session.items))
  await restoreTransfers()
  let previous = store.getState().connections.items
  // 只在连接树发生变化时保存，避免在 reducer 中执行 IPC 或持久化初始空列表。
  store.subscribe(() => {
    const items = store.getState().connections.items
    if (!session.save || previous === items) return
    previous = items
    void session.save(items).catch(() => {
      session.save = undefined
      render('无法加密保存连接。未保存的更改仅在本次会话中有效，请检查系统密钥服务和存储权限。')
    })
  })
  render(session.warning)
}

void start()
