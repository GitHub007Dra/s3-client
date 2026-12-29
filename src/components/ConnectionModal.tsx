import React, { useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { AppDispatch, RootState } from '../renderer/store';
import type { ConnectionConfig, ConnectionItem } from '../shared/types';
import { BucketsService } from '../renderer/services/modules/buckets';
import { selectConnection } from '../renderer/services/selection';
import { isUploadingBatch } from '../renderer/services/uploadQueue';
import { s3 } from '../renderer/services/s3Bridge';
import { addConnection, updateConnection } from '../renderer/store/slices/connectionsSlice';
import { ChevronDown, Database, X } from 'lucide-react';

interface ConnectionModalProps {
  onClose: () => void;
  editingItem: ConnectionItem | null;
  parentId: string | null;
}

const ConnectionModal: React.FC<ConnectionModalProps> = ({ onClose, editingItem, parentId }) => {
  const original = editingItem?.connection;
  const [connectionName, setConnectionName] = useState(original?.name ?? '');
  const [endpoint, setEndpoint] = useState(original?.endpoint ?? '');
  const [region, setRegion] = useState(original?.region ?? '');
  const [accessKey, setAccessKey] = useState(original?.accessKeyId ?? '');
  const [secretKey, setSecretKey] = useState(original?.secretAccessKey ?? '');
  const [sessionToken, setSessionToken] = useState(original?.sessionToken ?? '');
  const [showAdvanced, setShowAdvanced] = useState(Boolean(original?.region || original?.sessionToken));
  const [testResult, setTestResult] = useState<string | null>(null);
  const [isTesting, setIsTesting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const dispatch = useDispatch<AppDispatch>();
  const existingItems = useSelector((state: RootState) => state.connections.items);

  const isEditing = Boolean(original);
  const transfers = useSelector((state: RootState) => state.transfers.tasks);

  const readForm = (): ConnectionConfig | null => {
    if (!connectionName.trim() || !endpoint.trim() || !accessKey.trim() || !secretKey) {
      setTestResult('✗ 请填写所有必填字段');
      return null;
    }
    return {
      ...original,
      id: original?.id ?? crypto.randomUUID(),
      name: connectionName.trim(),
      endpoint: endpoint.trim(),
      region: region.trim() || 'us-east-1',
      accessKeyId: accessKey.trim(),
      secretAccessKey: secretKey,
      sessionToken: sessionToken || undefined,
      createdAt: original?.createdAt ?? new Date(),
      updatedAt: new Date(),
    };
  };

  const handleTestConnection = async () => {
    const config = readForm();
    if (!config) return;
    setIsTesting(true);
    setTestResult(null);
    try {
      await new BucketsService(s3).probe(config);
      setTestResult('✓ 连接成功!');
    } catch (error) {
      setTestResult('✗ 连接失败: ' + (error instanceof Error ? error.message : '未知错误'));
    } finally {
      setIsTesting(false);
    }
  };

  const handleSave = async () => {
    const config = readForm();
    if (!config) return;
    if (original) {
      const tasks = Object.values(transfers).filter(task => task.connectionId === original.id);
      const active = tasks.some(task => ['pending', 'uploading', 'downloading'].includes(task.status));
      const changesTarget = original.endpoint !== config.endpoint || original.region !== config.region;
      const resumable = tasks.some(task => task.status === 'paused' || task.status === 'failed');
      if (active || isUploadingBatch(original.id) || (changesTarget && resumable)) {
        setTestResult('✗ 该连接仍有传输任务，请先结束任务或移除未完成的任务。');
        return;
      }
    }

    // 检查是否已存在同名连接（编辑模式下排除自己）
    const isDuplicateName = existingItems.some(
      item =>
        item.type === 'connection' &&
        item.connection?.name === connectionName.trim() &&
        item.id !== (isEditing ? editingItem?.id : undefined)
    );
    
    if (isDuplicateName) {
      setTestResult('✗ 已存在同名连接，请使用其他名称');
      return;
    }

    setIsSaving(true);
    setTestResult(null);
    try {
      const s3Service = new BucketsService(s3);
      const buckets = await s3Service.probe(config);
      await s3Service.connect(config);
      if (isEditing) {
        dispatch(updateConnection(config));
      } else {
        dispatch(addConnection({ config, parentId }));
      }
      await dispatch(selectConnection(config, buckets));
      onClose();
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      setTestResult('✗ 保存失败: ' + errorMsg);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={isSaving ? undefined : onClose}>
      <div className="modal-content connection-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title-wrapper">
            <Database size={20} className="modal-icon" />
            <h2 className="modal-title">
              {isEditing ? '编辑连接' : '添加连接'}
            </h2>
          </div>
          <button className="modal-close-btn" onClick={isSaving ? undefined : onClose}>
            <X size={20} />
          </button>
        </div>

        <div className="modal-body">
          <div className="connection-form" onChangeCapture={() => setTestResult(null)}>
            <div className="form-grid" inert={isTesting || isSaving}>
              <div className="form-group">
                <label className="form-label">连接名称 *</label>
                <input
                  type="text"
                  value={connectionName}
                  onChange={(e) => setConnectionName(e.target.value)}
                  className="form-input"
                  placeholder="我的S3连接"
                />
              </div>

              <div className="form-group">
                <label className="form-label">Endpoint 地址 *</label>
                <input
                  type="text"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  className="form-input"
                  placeholder="https://s3.amazonaws.com"
                />
              </div>

              <div className="form-group">
                <label className="form-label">Access Key ID *</label>
                <input
                  type="text"
                  value={accessKey}
                  onChange={(e) => setAccessKey(e.target.value)}
                  className="form-input"
                  placeholder="Enter your Access Key ID"
                />
              </div>

              <div className="form-group">
                <label className="form-label">Secret Access Key *</label>
                <input
                  type="password"
                  value={secretKey}
                  onChange={(e) => setSecretKey(e.target.value)}
                  className="form-input"
                  placeholder="Enter your Secret Access Key"
                />
              </div>
            </div>

            <div className="form-advanced" inert={isTesting || isSaving}>
              <button
                type="button"
                className={`advanced-toggle ${showAdvanced ? 'expanded' : ''}`}
                onClick={() => setShowAdvanced((value) => !value)}
              >
                <ChevronDown size={14} />
                <span>高级选项</span>
              </button>

              {showAdvanced && (
                <div className="advanced-grid">
                  <div className="form-group">
                    <label className="form-label">
                      Region 区域
                      <span className="form-hint">（可选）</span>
                    </label>
                    <input
                      type="text"
                      value={region}
                      onChange={(e) => setRegion(e.target.value)}
                      className="form-input"
                      placeholder="例如 us-east-1"
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">
                      Session Token
                      <span className="form-hint">（可选）</span>
                    </label>
                    <input
                      type="password"
                      value={sessionToken}
                      onChange={(e) => setSessionToken(e.target.value)}
                      className="form-input"
                      placeholder="临时凭证的会话令牌"
                    />
                  </div>
                </div>
              )}
            </div>

            {testResult && (
              <div className={`test-result ${testResult.startsWith('✓') ? 'success' : 'error'}`}>
                {testResult}
              </div>
            )}

            <div className="form-actions">
              <button 
                className="btn btn-secondary"
                onClick={handleTestConnection}
                disabled={isTesting || isSaving}
              >
                {isTesting ? '测试中...' : '测试连接'}
              </button>
              <button 
                className="btn btn-primary"
                onClick={handleSave}
                disabled={isSaving || isTesting}
              >
                {isSaving ? '保存中...' : (isEditing ? '保存修改' : '添加连接')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ConnectionModal;
