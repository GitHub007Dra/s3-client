import React, { useState, useMemo, useCallback, useSyncExternalStore } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import type { RootState, AppDispatch } from '../renderer/store';
import { S3Service } from '../renderer/services/modules';
import { forgetDownloads, openDownload } from '../renderer/services/localDownloads';
import { cancelQueuedUpload, getUploadQueueSnapshot, subscribeUploadQueue } from '../renderer/services/uploadQueue';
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
  FolderOpen,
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
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  
  const platform = getPlatform();
  // Windows 使用二进制 (1024)，其他系统使用十进制 (1000)
  const k = platform === 'windows' ? 1024 : 1000;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(k))));
  
  // 显示 1 位小数
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + units[i];
};

// 格式化速度
const formatSpeed = (bytesPerSecond: number): string => {
  return formatFileSize(bytesPerSecond) + '/s';
};

// 格式化剩余时间
const formatTimeRemaining = (estimate: number): string => {
  const seconds = Math.ceil(estimate);
  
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

function TransferName({ path, name }: { path: string; name: string }) {
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  return (
    <span className="upload-name" title={folder + name}>
      {folder && <span className="upload-folder">{folder}</span>}
      <span className="transfer-item-filename">{name}</span>
    </span>
  );
}

type WaitingUpload = ReturnType<typeof getUploadQueueSnapshot>['waiting'][number];

const WaitingItem = React.memo(function WaitingItem({ item }: { item: WaitingUpload }) {
  return (
    <div className="transfer-item waiting">
      <div className="transfer-item-main">
        <div className="transfer-item-file">
          <span className="transfer-item-icon muted"><Clock size={16} /></span>
          <TransferName path={item.key} name={item.fileName} />
        </div>
        <span className="waiting-label">等待中</span>
        <div className="transfer-item-actions">
          <button type="button" className="action-btn cancel" title="取消排队"
            aria-label={`取消排队 ${item.key}`} onClick={() => cancelQueuedUpload(item.id)}>
            <X size={14} />
          </button>
        </div>
      </div>
    </div>
  );
});

// 大目录只渲染首批记录，统计始终包含整个队列。
const PAGE_SIZE = 50;
function TransferRows<T>({ items, render, label }: {
  items: readonly T[]; render: (item: T) => React.ReactNode; label: string;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <>
      {items.slice(0, limit).map(render)}
      {items.length > limit && (
        <button type="button" className="transfer-more" onClick={() => setLimit(limit + PAGE_SIZE)}>
          显示更多{label}（还有 {items.length - limit} 项）
        </button>
      )}
    </>
  );
}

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
  const isPending = task.status === 'pending';
  const isSkipped = task.status === 'skipped';
  const canOpen = isCompleted && task.type === 'download';
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');

  const handleOpen = async (action: 'open' | 'reveal') => {
    if (!canOpen || opening) return;
    setOpening(true);
    setOpenError('');
    try {
      await openDownload(task.id, action);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      setOpenError(message || '无法打开本地文件，请检查文件是否已移动或删除。');
    } finally {
      setOpening(false);
    }
  };

  // 计算剩余时间
  const timeRemaining = useMemo(() => {
    if (!isActive || !(task.speed > 0) || task.transferred >= task.total) return null;
    const remaining = (task.total - task.transferred) / task.speed;
    return formatTimeRemaining(remaining);
  }, [isActive, task.speed, task.total, task.transferred]);

  // 计算进度百分比
  const progressPercent = Math.min(100, Math.max(0, task.progress));
  const finalizing = isActive && task.total > 0 && task.transferred >= task.total;

  const statusColor = isFailed ? 'error' : isCompleted ? 'success' :
    isPaused ? 'warning' : isCancelled || isPending || isSkipped ? 'muted' : 'active';
  const FileArea = canOpen ? 'button' : 'div';

  return (
    <div className={`transfer-item ${task.status}`}>
      <div className="transfer-item-main">
        {/* 文件图标和名称 */}
        <FileArea
          className={canOpen ? 'transfer-item-file transfer-open' : 'transfer-item-file'}
          {...(canOpen && {
            type: 'button' as const,
            title: `打开文件 ${task.fileName}`,
            'aria-label': `打开文件 ${task.fileName}`,
            disabled: opening,
            onClick: () => void handleOpen('open'),
          })}
        >
          <span className={`transfer-item-icon ${statusColor}`}>
            {isPending ? <Clock size={16} /> : <FileText size={18} />}
          </span>
          <span className="transfer-item-info">
            {task.type === 'upload' || task.relativePath
              ? <TransferName path={task.relativePath ?? task.key} name={task.fileName} /> :
              <span className="transfer-item-filename" title={canOpen ? undefined : task.fileName}>
                {task.fileName}
              </span>}
            <span className="transfer-item-meta">
              <span className="meta-size">
                {isSkipped ? '已保留本地同名项目' : isPending && !task.transferred ? formatFileSize(task.total) :
                  `${formatFileSize(task.transferred)} / ${formatFileSize(task.total)}`}
              </span>
              {isActive && !finalizing && task.transferred > 0 && (
                <>
                  <span className="meta-separator">•</span>
                  <span className="meta-speed" title="最近 5 秒的平均传输速度">
                    <Zap size={10} />
                    {formatSpeed(task.speed)}
                  </span>
                </>
              )}
              {isActive && timeRemaining && (
                <>
                  <span className="meta-separator">•</span>
                  <span className="meta-time" title="预计剩余时间">
                    <Clock size={10} />
                    {timeRemaining}
                  </span>
                </>
              )}
            </span>
          </span>
        </FileArea>

        {/* 进度和操作 */}
        <div className="transfer-item-right">
          {/* 进度条和百分比 */}
          <div className="transfer-item-progress">
            {!isSkipped && !isPending && <div className="progress-bar-container">
              <div
                className={`progress-bar ${isFailed ? 'error' : ''} ${isCompleted ? 'success' : ''}`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>}
            <span className={`progress-percent ${statusColor}`}>
              {isPending ? '等待中' : isSkipped ? '已跳过' : isCompleted ? '完成' : isCancelled ? '已取消' : isPaused ? '已暂停' : isFailed ? '失败' :
                task.committing ? '保存中' : finalizing ? '处理中' : `${Math.floor(progressPercent)}%`}
            </span>
          </div>

          {/* 操作按钮 */}
          <div className="transfer-item-actions">
            {canOpen && (
              <button
                type="button"
                className="action-btn transfer-reveal"
                title="打开所在文件夹"
                aria-label={`在文件夹中显示 ${task.fileName}`}
                disabled={opening}
                onClick={() => void handleOpen('reveal')}
              >
                <FolderOpen size={16} />
              </button>
            )}
            {isActive && !task.committing && (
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
            {!task.committing && (isActive || isPaused || isPending) && (
              <button
                className="action-btn cancel"
                onClick={() => onCancel(task.id)}
                title="取消"
              >
                <X size={14} />
              </button>
            )}
            {(isCompleted || isFailed || isCancelled || isSkipped) && (
              <button
                className="action-btn remove"
                onClick={() => onRemove(task.id)}
                title="移除记录"
                aria-label={`移除记录 ${task.fileName}`}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 错误信息 */}
      {(task.error || openError) && (
        <div className="transfer-item-error" role="alert">
          <AlertCircle size={12} />
          {task.error || openError}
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

  const { waiting, scanning, discovered } = useSyncExternalStore(subscribeUploadQueue, getUploadQueueSnapshot);
  const showUploads = activeTab !== 'download';
  const hasActiveTasks = activeTasks.length > 0;
  const stats = useMemo(() => {
    const all = Object.values(tasks);
    const uploads = all.filter(task => task.type === 'upload').length;
    const uploading = activeTasks.filter(id => tasks[id].type === 'upload').length;
    return {
      total: all.length + waiting.length, uploads: uploads + waiting.length, downloads: all.length - uploads,
      uploading, downloading: activeTasks.length - uploading,
      completed: completedTasks.length, failed: failedTasks.length,
      pending: waiting.length + all.filter(task => task.status === 'pending').length,
      skipped: all.filter(task => task.status === 'skipped').length,
    };
  }, [tasks, activeTasks, waiting.length, completedTasks.length, failedTasks.length]);

  const { current, pending, history } = useMemo(() => {
    const current: TransferTask[] = [];
    const pending: TransferTask[] = [];
    const history: TransferTask[] = [];
    if (isExpanded) {
      for (const task of Object.values(tasks)) {
        if (activeTab !== 'all' && task.type !== activeTab) continue;
        if (task.status === 'pending') pending.push(task);
        else if (task.status === 'uploading' || task.status === 'downloading') current.push(task);
        else history.push(task);
      }
      history.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }
    return { current, pending, history };
  }, [isExpanded, tasks, activeTab]);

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
  const handleClearCompleted = useCallback(() => {
    forgetDownloads(completedTasks);
    dispatch(clearCompletedTransfers());
  }, [completedTasks, dispatch]);

  // 关闭面板
  const handleClose = useCallback(() => {
    setIsExpanded(false);
  }, []);

  // 如果没有任务，不显示组件
  if (!stats.total && !scanning) {
    return null;
  }

  const renderTask = (task: TransferTask) => (
    <TransferItem key={task.id} task={task} onPause={handlePause} onResume={handleResume}
      onCancel={handleCancel} onRemove={handleRemove} />
  );

  const [count, label] = hasActiveTasks ? [activeTasks.length, stats.pending ? `进行中 · ${stats.pending} 等待` : '传输中']
    : stats.pending ? [stats.pending, '等待中']
    : scanning ? [discovered, '扫描中']
    : failedTasks.length ? [failedTasks.length, '失败']
    : pausedTasks.length ? [pausedTasks.length, '已暂停']
    : completedTasks.length ? [completedTasks.length, '已完成']
    : stats.skipped ? [stats.skipped, '已跳过']
    : [stats.total, '传输任务'];

  return (
    <>
      {/* 浮动指示器（折叠时显示） */}
      {!isExpanded && (
        <button
          type="button"
          className="transfer-floating-indicator"
          aria-label={`打开传输中心，${count} ${label}`}
          onClick={() => setIsExpanded(true)}
        >
          <span className="indicator-content">
            <span className="indicator-count">{count}</span>
            <span className="indicator-text">{label}</span>
          </span>
          {hasActiveTasks && (
            <span className="indicator-progress">
              <span
                className="indicator-progress-bar" 
                style={{ 
                  width: `${
                    activeTasks.reduce((acc, id) => acc + tasks[id].progress, 0) / activeTasks.length
                  }%` 
                }} 
              />
            </span>
          )}
        </button>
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
                <span className="panel-count">{stats.total}</span>
              </div>
              <div className="panel-actions">
                {(stats.completed + stats.skipped > 0) && (
                  <button
                    className="panel-action-btn clear"
                    onClick={handleClearCompleted}
                    title="清除已完成"
                  >
                    <Trash2 size={14} />
                    {stats.skipped ? '清除已完成和已跳过' : '清除已完成'}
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
                全部
                <span className="tab-count">{stats.total}</span>
              </button>
              <button
                className={`transfer-tab ${activeTab === 'upload' ? 'active' : ''}`}
                onClick={() => setActiveTab('upload')}
              >
                <Upload size={12} />
                上传
                {stats.uploads > 0 && <span className="tab-badge">{stats.uploads}</span>}
              </button>
              <button
                className={`transfer-tab ${activeTab === 'download' ? 'active' : ''}`}
                onClick={() => setActiveTab('download')}
              >
                <Download size={12} />
                下载
                {stats.downloads > 0 && <span className="tab-badge">{stats.downloads}</span>}
              </button>
            </div>

            {showUploads && scanning && (
              <div className="transfer-scanning" role="status">
                <RefreshCw size={13} /> 正在扫描，已发现 {discovered} 个文件
              </div>
            )}
            <div className="transfer-list" key={activeTab}>
              {current.map(renderTask)}
              <TransferRows items={pending} label="等待下载的文件" render={renderTask} />
              {showUploads && <TransferRows items={waiting} label="等待任务"
                render={item => <WaitingItem key={item.id} item={item} />} />}
              <TransferRows items={history} label="记录" render={renderTask} />
              {!current.length && !pending.length && !history.length && !(showUploads && (scanning || waiting.length)) && (
                <div className="transfer-empty">
                  <div className="empty-icon">
                    <MoreHorizontal size={32} />
                  </div>
                  <p>该分类下暂无任务</p>
                </div>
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
                {stats.pending > 0 && (
                  <span className="stat-item waiting">
                    <Clock size={12} />
                    {stats.pending} 等待中
                  </span>
                )}
                {stats.downloading > 0 && (
                  <span className="stat-item downloading">
                    <Download size={12} />
                    {stats.downloading} 下载中
                  </span>
                )}
                {stats.skipped > 0 && (
                  <span className="stat-item waiting">{stats.skipped} 已跳过</span>
                )}
                {stats.failed > 0 && (
                  <span className="stat-item failed">
                    <AlertCircle size={12} />
                    {stats.failed} 失败
                  </span>
                )}
                {stats.completed > 0 && (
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
