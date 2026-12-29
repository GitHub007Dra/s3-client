import { useState } from 'react';
import { Provider, useSelector } from 'react-redux';
import { store, type RootState } from './renderer/store';
import Sidebar from './components/Sidebar';
import FileBrowser from './components/FileBrowser';
import ConnectionModal from './components/ConnectionModal';
import TransferProgress from './components/TransferProgress';
import type { ConnectionItem } from './shared/types';
import './App.css';
import './components/MoveDialog.css';
import './components/BatchToolbar.css';
import './components/BatchActions.css';

// 内部组件
function AppContent() {
  const currentBucket = useSelector((state: RootState) => state.files.currentBucket);
  const currentConnectionId = useSelector((state: RootState) => state.connections.currentConnectionId);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<ConnectionItem | null>(null);
  const [newConnectionParentId, setNewConnectionParentId] = useState<string | null>(null);

  const handleAddConnection = (parentId: string | null) => {
    setNewConnectionParentId(parentId);
    setEditingItem(null);
    setIsModalOpen(true);
  };

  const handleEditConnection = (item: ConnectionItem) => {
    setEditingItem(item);
    setNewConnectionParentId(null);
    setIsModalOpen(true);
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setEditingItem(null);
    setNewConnectionParentId(null);
  };

  return (
    <div className="app-container">
      <header className="app-header">
        <h1 className="app-title">S3client</h1>
      </header>
      
      <main className="app-main">
        <aside className="app-sidebar">
          <Sidebar 
            onAddConnection={handleAddConnection}
            onEditConnection={handleEditConnection}
          />
        </aside>
        
        <div className="app-workspace">
          {currentConnectionId ? (
            currentBucket ? (
              <FileBrowser
                key={currentBucket.id}
                bucket={currentBucket}
                connectionId={currentConnectionId}
              />
            ) : (
              <div className="bucket-view">
                <h2 className="view-title">存储桶列表</h2>
                <div className="bucket-placeholder">
                  <p>请从左侧选择一个存储桶来浏览文件</p>
                </div>
              </div>
            )
          ) : (
            <div className="workspace-empty">
              <div className="empty-icon">📁</div>
              <h2 className="empty-title">欢迎使用 S3client</h2>
              <p className="empty-description">
                这是一个跨平台的 S3 客户端工具，支持 AWS S3、MinIO、Cloudflare R2、阿里云 OSS、腾讯云 COS 等多种 S3 兼容存储服务。
              </p>
              <div className="empty-steps">
                <h3>开始使用：</h3>
                <ol>
                  <li>右键点击左侧空白处或点击 + 按钮</li>
                  <li>创建目录或添加新的 S3 连接</li>
                  <li>填写 Endpoint、Region、Access Key 和 Secret Key</li>
                  <li>点击"测试连接"验证配置</li>
                  <li>点击"保存"添加连接</li>
                  <li>选择已保存的连接查看存储桶</li>
                  <li>选择存储桶浏览文件</li>
                </ol>
              </div>
              <div className="empty-features">
                <h3>功能特性：</h3>
                <ul>
                  <li>✓ 自定义目录结构管理连接</li>
                  <li>✓ 文件和文件夹批量上传、下载</li>
                  <li>✓ 分片上传大文件</li>
                  <li>✓ 预签名链接生成</li>
                  <li>✓ 拖拽支持</li>
                  <li>✓ 右键菜单操作</li>
                </ul>
              </div>
            </div>
          )}
        </div>
      </main>

      {/* 连接管理弹窗 */}
      {isModalOpen && <ConnectionModal
        onClose={handleCloseModal}
        editingItem={editingItem}
        parentId={newConnectionParentId}
      />}

      {/* 底部传输进度栏 */}
      <TransferProgress />
    </div>
  );
}

// 主组件，提供 Redux Provider
function App() {
  return (
    <Provider store={store}>
      <AppContent />
    </Provider>
  );
}

export default App;
