import React, { useState, useMemo, useCallback } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import type { RootState, AppDispatch } from '../renderer/store';
import { S3Service } from '../renderer/services/modules';
import {
  clearCompletedTransfers,
  type TransferTask,
  type TransferType,
} from '../renderer/store/slices/transfersSlice';
import {
  Upload,
  Download,
  Pause,
  Play,
  X,
  Trash2,
  ChevronDown,
  FileText,
  CheckCircle2,
  AlertCircle,
  Clock,
  Zap,
  MoreHorizontal,
  RefreshCw,
} from 'lucide-react';
import './TransferProgress.css';

// 检测操作系统平台
const getPlatform = (): 'macos' | 'windows' | 'linux' | 'unknown' => {
  const userAgent = navigator.userAgent.toLowerCase();
  if (userAgent.includes('mac') || userAgent.includes('darwin')) return 'macos';
  if (userAgent.includes('win')) return 'windows';
  if (userAgent.includes('linux')) return 'linux';
  return 'unknown';
};

// 格式化文件大小（根据操作系统自动选择计算方式）
// macOS/Linux 使用十进制 (1000)，Windows 使用二进制 (1024)
const formatFileSize = (bytes: number): string => {
  if (bytes === 0) return '0 B';
  
  const platform = getPlatform();
  // Windows 使用二进制 (1024)，其他系统使用十进制 (1000)
  const k = platform === 'windows' ? 1024 : 1000;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  
  // 显示 1 位小数
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + units[i];
};

// 格式化速度
const formatSpeed = (bytesPerSecond: number): string => {
  if (bytesPerSecond === 0) return '-';
  return formatFileSize(bytesPerSecond) + '/s';
};

// 格式化剩余时间
const formatTimeRemaining = (seconds: number): string => {
  if (!isFinite(seconds) || seconds <= 0) return '-';
  
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  } else if (minutes > 0) {
    return `${minutes}m ${secs}s`;
  } else {
    return `${secs}s`;
  }
};

// 获取文件图标
const getFileIcon = (fileName: string) => {
  const ext = fileName.split('.').pop()?.toLowerCase();
  if (!ext) return <FileText size={18} />;
  
  // 可以根据扩展名返回不同图标
  return <FileText size={18} />;
};

// 单个任务项组件
interface TransferItemProps {
  task: TransferTask;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onRemove: (id: string) => void;
}

const TransferItem: React.FC<TransferItemProps> = ({
  task,
  onPause,
  onResume,
  onCancel,
  onRemove,
}) => {
  const isActive = task.status === 'uploading' || task.status === 'downloading';
  const isPaused = task.status === 'paused';
  const isCompleted = task.status === 'completed';
  const isFailed = task.status === 'failed';
  const isCancelled = task.status === 'cancelled';

  // 计算剩余时间
  const timeRemaining = useMemo(() => {
    if (!isActive || task.speed === 0) return null;
    const remaining = (task.total - task.transferred) / task.speed;
    return formatTimeRemaining(remaining);
  }, [isActive, task.speed, task.total, task.transferred]);

  // 计算进度百分比
  const progressPercent = Math.min(100, Math.max(0, task.progress));

  const statusColor = isFailed ? 'error' : isCompleted ? 'success' :
    isPaused ? 'warning' : isCancelled ? 'muted' : 'active';

  return (
    <div className={`transfer-item ${task.status}`}>
      <div className="transfer-item-main">
        {/* 文件图标和名称 */}
        <div className="transfer-item-file">
          <div className={`transfer-item-icon ${statusColor}`}>
            {getFileIcon(task.fileName)}
          </div>
          <div className="transfer-item-info">
            <span className="transfer-item-filename" title={task.fileName}>
              {task.fileName}
            </span>
            <div className="transfer-item-meta">
              <span className="meta-size">
                {formatFileSize(task.transferred)} / {formatFileSize(task.total)}
              </span>
              {isActive && task.speed > 0 && (
                <>
                  <span className="meta-separator">•</span>
                  <span className="meta-speed">
                    <Zap size={10} />
                    {formatSpeed(task.speed)}
                  </span>
                </>
              )}
              {isActive && timeRemaining && (
                <>
                  <span className="meta-separator">•</span>
                  <span className="meta-time">
                    <Clock size={10} />
                    {timeRemaining}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* 进度和操作 */}
        <div className="transfer-item-right">
          {/* 进度条和百分比 */}
          <div className="transfer-item-progress">
            <div className="progress-bar-container">
              <div
                className={`progress-bar ${isFailed ? 'error' : ''} ${isCompleted ? 'success' : ''}`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <span className={`progress-percent ${statusColor}`}>
              {isCompleted ? '完成' : isCancelled ? '已取消' : isPaused ? '已暂停' : isFailed ? '失败' : `${Math.round(progressPercent)}%`}
            </span>
          </div>

          {/* 操作按钮 */}
          <div className="transfer-item-actions">
            {isActive && (
              <button
                className="action-btn pause"
                onClick={() => onPause(task.id)}
                title="暂停"
              >
                <Pause size={14} />
              </button>
            )}
            {isPaused && (
              <button
                className="action-btn resume"
                onClick={() => onResume(task.id)}
                title={task.type === 'upload' ? '从头重新上传' : '继续'}
              >
                <Play size={14} />
              </button>
            )}
            {isFailed && (
              <button
                className="action-btn resume"
                onClick={() => onResume(task.id)}
                title="重试"
              >
                <Play size={14} />
              </button>
            )}
            {(isActive || isPaused) && (
              <button
                className="action-btn cancel"
                onClick={() => onCancel(task.id)}
                title="取消"
              >
                <X size={14} />
              </button>
            )}
            {(isCompleted || isFailed || isCancelled) && (
              <button
                className="action-btn remove"
                onClick={() => onRemove(task.id)}
                title="移除"
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 错误信息 */}
      {task.error && (
        <div className="transfer-item-error">
          <AlertCircle size={12} />
          {task.error}
        </div>
      )}
    </div>
  );
};

// 主组件
const TransferProgress: React.FC = () => {
  const dispatch = useDispatch<AppDispatch>();
  const [isExpanded, setIsExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<TransferType | 'all'>('all');

  const { tasks, activeTasks, completedTasks, failedTasks, pausedTasks } = useSelector(
    (state: RootState) => state.transfers
  );

  const taskCount = Object.keys(tasks).length;

  // 过滤任务
  const filteredTasks = useMemo(() => {
    let taskList = Object.values(tasks);
    if (activeTab !== 'all') {
      taskList = taskList.filter((task) => task.type === activeTab);
    }
    // 按创建时间倒序排列
    return taskList.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }, [tasks, activeTab]);

  // 统计
  const stats = useMemo(() => {
    const uploading = activeTasks.filter(
      (id) => tasks[id]?.type === 'upload'
    ).length;
    const downloading = activeTasks.filter(
      (id) => tasks[id]?.type === 'download'
    ).length;
    return { uploading, downloading, completed: completedTasks.length, failed: failedTasks.length };
  }, [activeTasks, completedTasks, failedTasks, tasks]);

  // 是否有活动任务
  const hasActiveTasks = activeTasks.length > 0;

  const s3Service = useMemo(() => new S3Service(dispatch), [dispatch]);
  const handlePause = useCallback((id: string) => s3Service.pauseTransfer(id), [s3Service]);

  const handleResume = useCallback((id: string) => {
    const task = tasks[id];
    if (!task) return;

    const resume = async (file?: File) => {
      try {
        await s3Service.resumeTransfer(task, file);
      } catch (error) {
        // 传输服务会将失败原因显示在对应的任务中。
        if (!(error instanceof Error && error.name === 'AbortError')) {
          console.error('恢复传输失败', error);
        }
      }
    };

    if (task.type === 'upload' && !s3Service.getUploadFile(id)) {
      // 暂停和失败的上传都可能来自上一次会话。
      const input = document.createElement('input');
      input.type = 'file';
      input.onchange = () => {
        const file = input.files?.[0];
        if (!file) return;
        if (file.name !== task.fileName || file.size !== task.total) {
          alert(`请选择原文件 ${task.fileName}（${task.total} 字节）`);
          return;
        }
        void resume(file);
      };
      input.click();
      return;
    }
    void resume();
  }, [s3Service, tasks]);

  const handleCancel = useCallback((id: string) => s3Service.cancelTransfer(id), [s3Service]);
  const handleRemove = useCallback((id: string) => s3Service.removeTransfer(id), [s3Service]);
  const handleClearCompleted = useCallback(() => dispatch(clearCompletedTransfers()), [dispatch]);

  // 关闭面板
  const handleClose = useCallback(() => {
    setIsExpanded(false);
  }, []);

  // 如果没有任务，不显示组件
  if (taskCount === 0) {
    return null;
  }

  const [count, label] = hasActiveTasks ? [activeTasks.length, '传输中']
    : failedTasks.length ? [failedTasks.length, '失败']
    : pausedTasks.length ? [pausedTasks.length, '已暂停']
    : completedTasks.length ? [completedTasks.length, '已完成']
    : [taskCount, '传输任务'];

  return (
    <>
      {/* 浮动指示器（折叠时显示） */}
      {!isExpanded && (
        <div 
          className="transfer-floating-indicator"
          onClick={() => setIsExpanded(true)}
        >
          <div className="indicator-content">
            <span className="indicator-count">{count}</span>
            <span className="indicator-text">{label}</span>
          </div>
          {hasActiveTasks && (
            <div className="indicator-progress">
              <div 
                className="indicator-progress-bar" 
                style={{ 
                  width: `${
                    activeTasks.reduce((acc, id) => acc + tasks[id].progress, 0) / activeTasks.length
                  }%` 
                }} 
              />
            </div>
          )}
        </div>
      )}

      {/* 展开的面板 */}
      {isExpanded && (
        <div className="transfer-panel-overlay" onClick={handleClose}>
          <div className="transfer-panel" onClick={(e) => e.stopPropagation()}>
            {/* 面板头部 */}
            <div className="transfer-panel-header">
              <div className="panel-title">
                <div className="panel-icon">
                  <RefreshCw size={22} />
                </div>
                <span>传输中心</span>
                <span className="panel-count">{taskCount}</span>
              </div>
              <div className="panel-actions">
                {completedTasks.length > 0 && (
                  <button
                    className="panel-action-btn clear"
                    onClick={handleClearCompleted}
                    title="清除已完成"
                  >
                    <Trash2 size={14} />
                    清除已完成
                  </button>
                )}
                <button
                  className="panel-action-btn close"
                  onClick={handleClose}
                  title="关闭"
                >
                  <ChevronDown size={18} />
                </button>
              </div>
            </div>

            {/* 标签页 */}
            <div className="transfer-tabs">
              <button
                className={`transfer-tab ${activeTab === 'all' ? 'active' : ''}`}
                onClick={() => setActiveTab('all')}
              >
                <span className="transfer-tab-icon" aria-hidden="true" />
                全部
                <span className="tab-count">{Object.keys(tasks).length}</span>
              </button>
              <button
                className={`transfer-tab ${activeTab === 'upload' ? 'active' : ''}`}
                onClick={() => setActiveTab('upload')}
              >
                <Upload size={12} />
                上传
                {stats.uploading > 0 && <span className="tab-badge">{stats.uploading}</span>}
              </button>
              <button
                className={`transfer-tab ${activeTab === 'download' ? 'active' : ''}`}
                onClick={() => setActiveTab('download')}
              >
                <Download size={12} />
                下载
                {stats.downloading > 0 && <span className="tab-badge">{stats.downloading}</span>}
              </button>
            </div>

            {/* 任务列表 */}
            <div className="transfer-list">
              {filteredTasks.length === 0 ? (
                <div className="transfer-empty">
                  <div className="empty-icon">
                    <MoreHorizontal size={32} />
                  </div>
                  <p>该分类下暂无任务</p>
                </div>
              ) : (
                filteredTasks.map((task) => (
                  <TransferItem
                    key={task.id}
                    task={task}
                    onPause={handlePause}
                    onResume={handleResume}
                    onCancel={handleCancel}
                    onRemove={handleRemove}
                  />
                ))
              )}
            </div>

            {/* 底部统计 */}
            <div className="transfer-panel-footer">
              <div className="footer-stats">
                {stats.uploading > 0 && (
                  <span className="stat-item uploading">
                    <Upload size={12} />
                    {stats.uploading} 上传中
                  </span>
                )}
                {stats.downloading > 0 && (
                  <span className="stat-item downloading">
                    <Download size={12} />
                    {stats.downloading} 下载中
                  </span>
                )}
                {stats.failed > 0 && (
                  <span className="stat-item failed">
                    <AlertCircle size={12} />
                    {stats.failed} 失败
                  </span>
                )}
                {stats.completed > 0 && !hasActiveTasks && (
                  <span className="stat-item completed">
                    <CheckCircle2 size={12} />
                    {stats.completed} 已完成
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export default TransferProgress;
