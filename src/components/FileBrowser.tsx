import React, { useEffect, useLayoutEffect, useMemo, useReducer, useState, useRef } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import type { RootState, AppDispatch } from '../renderer/store';
import type { FileItem, Bucket } from '../shared/types';
import { setFiles, setCurrentPath, setBreadcrumb, setLoading, setError } from '../renderer/store/slices/filesSlice';
import { S3Service } from '../renderer/services/modules';
import { snapshotDrop, uploadBatch } from '../renderer/services/uploadQueue';
import { toDirectoryItems } from '../renderer/services/modules/objects';
import { runFileBatch, type BatchProgress } from '../renderer/services/fileBatch';
import { DeleteDialog, BatchNotice, ScanDialog, type OperationNotice } from './BatchActions';
import MoveDialog from './MoveDialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Folder, FileText, Download, Share2, Trash2, FolderInput, FolderDown, Ellipsis } from 'lucide-react';

interface FileBrowserProps {
  bucket: Bucket | null;
  connectionId: string | null;
}

const PAGE_SIZE = 200;

const FileBrowser: React.FC<FileBrowserProps> = ({ bucket, connectionId }) => {
  const dispatch = useDispatch<AppDispatch>();
  const currentPath = useSelector((state: RootState) => state.files.currentPath);
  // 异步上传等操作完成时，仅刷新此时可见的目录。
  const [revision, handleRefresh] = useReducer((value: number) => value + 1, 0);

  useLayoutEffect(() => {
    if (!bucket || !connectionId) return;
    let active = true;
    const s3Service = new S3Service(dispatch);
    dispatch(setLoading(true));
    dispatch(setError(null));
    dispatch(setFiles([]));
    dispatch(setBreadcrumb(currentPath ? currentPath.slice(0, -1).split('/') : []));

    const loadFiles = async () => {
      try {
        const objects = await s3Service.listObjects(connectionId, bucket.name, currentPath);
        if (active) dispatch(setFiles(toDirectoryItems(objects, currentPath)));
      } catch (err) {
        if (active) dispatch(setError(err instanceof Error ? err.message : '加载文件失败'));
      } finally {
        if (active) dispatch(setLoading(false));
      }
    };
    void loadFiles();
    return () => { active = false; };
  }, [bucket, connectionId, currentPath, dispatch, revision]);

  if (!bucket || !connectionId) {
    return (
      <div className="file-browser-empty">
        <div className="empty-icon">📂</div>
        <p className="text-gray-500">请选择一个存储桶</p>
      </div>
    );
  }

  // 目录变化时重置页码、选择及弹窗，原目录中开始的上传仍可刷新当前视图。
  return (
    <DirectoryView
      key={JSON.stringify([connectionId, bucket.id, currentPath])}
      bucket={bucket}
      connectionId={connectionId}
      currentPath={currentPath}
      handleRefresh={handleRefresh}
    />
  );
};

interface DirectoryViewProps {
  bucket: Bucket;
  connectionId: string;
  currentPath: string;
  handleRefresh: () => void;
}

const DirectoryView: React.FC<DirectoryViewProps> = ({ bucket, connectionId, currentPath, handleRefresh }) => {
  const dispatch = useDispatch<AppDispatch>();
  const items = useSelector((state: RootState) => state.files.items);
  const breadcrumb = useSelector((state: RootState) => state.files.breadcrumb);
  const loading = useSelector((state: RootState) => state.files.loading);
  const error = useSelector((state: RootState) => state.files.error);
  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
  const anchorPath = useRef<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{ kind: 'move' | 'delete'; items: FileItem[] } | null>(null);
  const [progress, setProgress] = useState<BatchProgress | null>(null);
  const [result, setResult] = useState<OperationNotice | null>(null);
  const [scan, setScan] = useState<BatchProgress | null>(null);
  const scanning = useRef<AbortController | null>(null);
  useEffect(() => () => scanning.current?.abort(), []);
  const executing = useRef(false);
  const [showNewFolderModal, setShowNewFolderModal] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [showShareModal, setShowShareModal] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const [requestedPage, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount);
  const pageItems = items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const handleBreadcrumbClick = (index: number) => {
    const path = index < 0 ? '' : breadcrumb.slice(0, index + 1).join('/') + '/';
    dispatch(setCurrentPath(path));
  };

  const handleNavigateUp = () => {
    handleBreadcrumbClick(breadcrumb.length - 2);
  };

  // 刷新时列表会暂时为空，加载完成后只保留当前目录中仍存在的完整路径。
  const selected = useMemo(() => selectedItems.size
    ? items.filter(item => selectedItems.has(item.path))
    : [], [items, selectedItems]);
  if (!loading && selectedItems.size > selected.length) {
    setSelectedItems(new Set(selected.map(item => item.path)));
  }
  const selecting = selected.length > 0;
  const selectedFolders = selected.filter(item => item.isFolder).length;
  const pageSelectedCount = pageItems.filter(item => selectedItems.has(item.path)).length;
  const pageSelected = pageSelectedCount > 0 && pageSelectedCount === pageItems.length;
  const pageAction = pageSelected ? '取消本页全选' : '全选本页';

  const clearSelection = () => {
    anchorPath.current = null;
    setSelectedItems(new Set());
  };

  const execute = async (action: { kind: 'move'; target: string } | { kind: 'delete' }) => {
    if (!pendingAction || pendingAction.kind !== action.kind || executing.current) return;
    executing.current = true;
    setResult(null);
    try {
      const outcome = await runFileBatch(
        new S3Service(dispatch), { connectionId, bucket: bucket.name, prefix: currentPath },
        { ...action, items: pendingAction.items }, setProgress,
      );
      anchorPath.current = null;
      setSelectedItems(new Set(outcome.issues.map(issue => issue.path)));
      setResult(outcome);
    } catch (reason) {
      alert(reason instanceof Error ? reason.message : '请刷新后重新选择项目');
    } finally {
      executing.current = false;
      setProgress(null);
      setPendingAction(null);
      handleRefresh();
    }
  };

  useEffect(() => {
    if (!selecting || pendingAction || showNewFolderModal || showShareModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], .modal-overlay')) return;
      clearSelection();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selecting, pendingAction, showNewFolderModal, showShareModal]);

  const togglePage = () => {
    anchorPath.current = null;
    const next = new Set(selectedItems);
    for (const item of pageItems) {
      if (pageSelected) next.delete(item.path);
      else next.add(item.path);
    }
    setSelectedItems(next);
  };

  const toggleItem = (index: number, shift: boolean) => {
    const { path } = pageItems[index];
    // 范围选择仅作用于本页，不隐式选中其他页的项目。
    const anchor = shift && selecting ? pageItems.findIndex(item => item.path === anchorPath.current) : -1;
    const start = anchor < 0 ? index : anchor;
    if (anchor < 0) anchorPath.current = path;
    const next = new Set(selectedItems);
    for (let i = Math.min(start, index); i <= Math.max(start, index); i++) {
      if (selectedItems.has(path)) next.delete(pageItems[i].path);
      else next.add(pageItems[i].path);
    }
    setSelectedItems(next);
  };

  const handleRangeKey = (event: React.KeyboardEvent, index: number) => {
    if (event.key === ' ' && event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) toggleItem(index, true);
    }
  };

  // 处理文件上传
  const handleUploadClick = () => {
    fileInputRef.current?.click();
  };

  // 处理文件夹上传
  const handleUploadFolderClick = () => {
    folderInputRef.current?.click();
  };

  // 处理拖拽进入
  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  // 处理拖拽离开
  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  // 处理拖拽悬停
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const upload = async (sources: (File | FileSystemEntry)[], notifySuccess = false) => {
    if (!sources.length) return;
    const service = new S3Service(dispatch);
    const result = await uploadBatch(
      { connectionId, bucket: bucket.name, prefix: currentPath },
      sources,
      service.uploadFile.bind(service),
    );
    if (result.succeeded) handleRefresh();
    if (result.failed) {
      alert(`上传完成，成功 ${result.succeeded} 个，失败 ${result.failed} 个。\n${result.firstError}`);
    } else if (notifySuccess && result.succeeded && !result.stopped) {
      alert(`成功上传 ${result.succeeded} 个文件`);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    void upload(snapshotDrop(e.dataTransfer));
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.currentTarget.files ?? []);
    const folder = e.currentTarget.webkitdirectory;
    e.currentTarget.value = '';
    void upload(files, folder);
  };

  // 新建文件夹
  const handleNewFolderClick = () => {
    setNewFolderName('');
    setShowNewFolderModal(true);
  };

  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) return;

    const s3Service = new S3Service(dispatch);
    const folderKey = currentPath + newFolderName.trim() + '/';
    
    try {
      await s3Service.createFolder(connectionId, bucket.name, folderKey);
      setShowNewFolderModal(false);
      setNewFolderName('');
      handleRefresh();
    } catch (err) {
      console.error('Create folder failed:', err);
      alert(`创建文件夹失败: ${err instanceof Error ? err.message : '未知错误'}`);
    }
  };

  // 下载文件
  const downloadTo = async (selection: FileItem[]) => {
    if (scanning.current) return;
    const controller = new AbortController();
    scanning.current = controller;
    try {
      const outcome = await new S3Service(dispatch).downloadSelection(
        connectionId, bucket.name, currentPath, selection, controller.signal, setScan,
      );
      if (!outcome || controller.signal.aborted) return;
      clearSelection();
      setResult(outcome.issues.length || !outcome.count ? { kind: 'download', ...outcome } : null);
    } catch (reason) {
      if (!controller.signal.aborted) alert(reason instanceof Error ? reason.message : '无法准备下载');
    } finally {
      if (scanning.current === controller) {
        scanning.current = null;
        setScan(null);
      }
    }
  };

  const cancelScan = () => {
    scanning.current?.abort();
    scanning.current = null;
    setScan(null);
  };

  const handleDownload = async (item: FileItem) => {
    if (item.isFolder) return;

    const s3Service = new S3Service(dispatch);
    
    try {
      // 使用带传输任务的方式下载，会在 TransferProgress 面板显示
      await s3Service.downloadFile(connectionId, bucket.name, item.path, item.name);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      console.error('Download failed:', err);
      alert(`下载失败: ${err instanceof Error ? err.message : '未知错误'}`);
    }
  };

  // 分享文件
  const handleShare = async (item: FileItem) => {
    if (item.isFolder) return;

    const s3Service = new S3Service(dispatch);
    
    try {
      const presignedUrl = await s3Service.getPresignedUrl(connectionId, bucket.name, item.path, 86400); // 24小时
      setShareUrl(presignedUrl.url);
      setShowShareModal(true);
    } catch (err) {
      console.error('Share failed:', err);
      alert(`生成分享链接失败: ${err instanceof Error ? err.message : '未知错误'}`);
    }
  };

  const copyShareUrl = () => {
    if (shareUrl) {
      navigator.clipboard.writeText(shareUrl);
      alert('分享链接已复制到剪贴板');
    }
  };

  const formatSize = (bytes: number): string => {
    if (bytes === 0) return '-';
    
    // 检测操作系统平台
    const userAgent = navigator.userAgent.toLowerCase();
    const isWindows = userAgent.includes('win');
    
    // Windows 使用二进制 (1024)，macOS/Linux 使用十进制 (1000)
    const k = isWindows ? 1024 : 1000;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    
    // 显示 1 位小数
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const formatDate = (date: Date): string => {
    return new Date(date).toLocaleString('zh-CN');
  };

  return (
    <div
      className="file-browser"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      style={isDragging ? {
        border: '2px dashed #10b981',
        backgroundColor: 'rgba(16, 185, 129, 0.1)'
      } : undefined}
    >
      {/* 工具栏 */}
      {selecting ? (
        <div className="file-toolbar batch-toolbar" role="group" aria-label="批量操作">
          <span className="batch-count" role="status">
            已选择 {selected.length} 项
            <span className="batch-detail">（{selectedFolders} 个文件夹、{selected.length - selectedFolders} 个文件）</span>
          </span>
          <button className="toolbar-btn batch-page" title={pageAction} onClick={togglePage}>{pageAction}</button>
          <button className="toolbar-btn batch-download" title="下载到" onClick={() => void downloadTo(selected)}>
            <FolderDown size={15} />下载到
          </button>
          <button
            className="toolbar-btn primary batch-move"
            title="移动到"
            onClick={() => setPendingAction({ kind: 'move', items: selected })}
          >
            <FolderInput size={15} />移动到
          </button>
          <button
            className="toolbar-btn batch-delete"
            title="删除"
            onClick={() => setPendingAction({ kind: 'delete', items: selected })}
          >
            <Trash2 size={15} />删除
          </button>
          <button className="toolbar-btn batch-clear" title="取消选择" onClick={clearSelection}>取消选择</button>
        </div>
      ) : (
        <div className="file-toolbar">
          <div className="toolbar-left">
            <button
              className="toolbar-btn"
              onClick={handleNavigateUp}
              disabled={!currentPath}
              title="返回上级"
            >
              返回上级
            </button>
            <button className="toolbar-btn" onClick={handleRefresh} title="刷新">
              刷新
            </button>
            <button className="toolbar-btn" onClick={handleNewFolderClick} title="新建文件夹">
              新建文件夹
            </button>
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileChange}
              style={{ display: 'none' }}
              multiple
            />
            <button className="toolbar-btn primary" onClick={handleUploadClick} title="上传文件">
              上传文件
            </button>
            <input
              type="file"
              ref={folderInputRef}
              onChange={handleFileChange}
              style={{ display: 'none' }}
              {...{ webkitdirectory: '' }}
              multiple
            />
            <button className="toolbar-btn primary" onClick={handleUploadFolderClick} title="上传文件夹">
              上传文件夹
            </button>
          </div>
        </div>
      )}

      {/* 面包屑导航 */}
      <div style={{
        display: 'flex',
        flexDirection: 'row',
        justifyContent: 'flex-start',
        alignItems: 'center',
        width: '100%',
        padding: '8px 16px',
        borderBottom: '1px solid var(--border-color)',
        backgroundColor: 'var(--bg-secondary)',
        fontSize: '13px',
        boxSizing: 'border-box',
        overflowX: 'auto',
        overflowY: 'hidden',
        margin: 0
      }}>
        <span
          onClick={() => dispatch(setCurrentPath(''))}
          style={{ color: '#10b981', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}
        >
          {bucket.name}
        </span>
        {breadcrumb.map((part, index) => (
          <React.Fragment key={index}>
            <span style={{ margin: '0 4px', color: '#ccc' }}>›</span>
            <span
              onClick={() => handleBreadcrumbClick(index)}
              style={{
                color: index === breadcrumb.length - 1 ? 'var(--text-primary)' : 'var(--text-secondary)',
                cursor: 'pointer',
                fontWeight: index === breadcrumb.length - 1 ? 500 : 400,
                whiteSpace: 'nowrap'
              }}
            >
              {part || '(未命名)'}
            </span>
          </React.Fragment>
        ))}
      </div>

      {result && (
        <BatchNotice result={result} bucket={bucket.name}
          onOpen={path => dispatch(setCurrentPath(path))} onClose={() => setResult(null)} />
      )}

      {/* 文件列表 */}
      <div className="file-list-container" key={page}>
        {loading ? (
          <div className="file-loading">
            <div className="loading-spinner"></div>
            <p>加载中...</p>
          </div>
        ) : error ? (
          <div className="file-error">
            <p className="text-red-500">❌ {error}</p>
          </div>
        ) : items.length === 0 ? (
          <div className="file-empty">
            <div className="empty-icon">📭</div>
            <p className="text-gray-500">此文件夹为空</p>
          </div>
        ) : (
          <table className="file-table">
            <thead>
              <tr>
                <th className="col-select">
                  <label title={pageAction}>
                    <input
                      className="page-select"
                      type="checkbox"
                      aria-label="全选本页"
                      checked={pageSelected}
                      ref={input => { if (input) input.indeterminate = pageSelectedCount > 0 && !pageSelected; }}
                      onChange={togglePage}
                    />
                  </label>
                </th>
                <th className="col-name">名称</th>
                <th className="col-size">大小</th>
                <th className="col-date">修改日期</th>
                <th className="col-actions">{!selecting && '操作'}</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((item, index) => (
                <tr
                  key={item.path}
                  className={`file-row ${selectedItems.has(item.path) ? 'selected' : ''}`}
                  onClick={event => {
                    if (item.isFolder && !event.shiftKey && !selecting) {
                      dispatch(setCurrentPath(item.path));
                    } else {
                      toggleItem(index, event.shiftKey);
                    }
                  }}
                >
                  <td className="col-select" onClick={event => event.stopPropagation()}>
                    <label title={`选择 ${item.name || '(未命名)'}`}>
                      <input
                        className="row-select"
                        type="checkbox"
                        aria-label={`选择 ${item.isFolder ? '文件夹' : '文件'} ${item.name || '(未命名)'}`}
                        checked={selectedItems.has(item.path)}
                        onKeyDown={event => handleRangeKey(event, index)}
                        onChange={event => toggleItem(index, event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey)}
                      />
                    </label>
                  </td>
                  <td className="col-name">
                    <button
                      className="file-item-wrapper"
                      title={item.name || '(未命名)'}
                      onClick={event => {
                        if (!item.isFolder || event.shiftKey) return;
                        event.stopPropagation();
                        dispatch(setCurrentPath(item.path));
                      }}
                      onKeyDown={event => handleRangeKey(event, index)}
                    >
                      {item.isFolder ? (
                        <Folder className="file-icon folder-icon" size={14} />
                      ) : (
                        <FileText className="file-icon file-type-icon" size={14} />
                      )}
                      <span className="file-name">{item.name || '(未命名)'}</span>
                    </button>
                  </td>
                  <td className="col-size">{formatSize(item.size || 0)}</td>
                  <td className="col-date">{item.lastModified ? formatDate(item.lastModified) : '-'}</td>
                  <td className="col-actions" onClick={event => event.stopPropagation()}>
                    {!selecting && (
                      <DropdownMenu.Root modal={false}>
                        <DropdownMenu.Trigger
                          className="row-more"
                          title="更多操作"
                          aria-label={`${item.name || '(未命名)'} 的更多操作`}
                        >
                          <Ellipsis size={17} />
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                          <DropdownMenu.Content className="file-actions-menu" align="end" sideOffset={4} collisionPadding={8}>
                            <DropdownMenu.Item title="下载到" onSelect={() => void downloadTo([item])}>
                              <FolderDown size={15} />下载到
                            </DropdownMenu.Item>
                            <DropdownMenu.Item title="移动" onSelect={() => setPendingAction({ kind: 'move', items: [item] })}>
                              <FolderInput size={15} />移动到
                            </DropdownMenu.Item>
                            {!item.isFolder && (
                              <>
                                <DropdownMenu.Item title="下载" onSelect={() => void handleDownload(item)}>
                                  <Download size={15} />另存为
                                </DropdownMenu.Item>
                                <DropdownMenu.Item title="分享" onSelect={() => void handleShare(item)}>
                                  <Share2 size={15} />分享
                                </DropdownMenu.Item>
                              </>
                            )}
                            <DropdownMenu.Separator className="file-actions-separator" />
                            <DropdownMenu.Item title="删除" className="file-actions-delete" onSelect={() => setPendingAction({ kind: 'delete', items: [item] })}>
                              <Trash2 size={15} />删除
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                      </DropdownMenu.Root>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 状态栏 */}
      <div className="file-statusbar" style={{ alignItems: 'center' }}>
        <span>共 {items.length} 个项目</span>
        {pageCount > 1 && (
          <nav className="toolbar-right" aria-label="文件列表分页" style={{ alignItems: 'center' }}>
            <button className="toolbar-btn" disabled={page === 1} onClick={() => setPage(page - 1)}>
              上一页
            </button>
            <select
              className="toolbar-btn"
              aria-label="跳转到页码"
              value={page}
              onChange={event => setPage(Number(event.target.value))}
            >
              {Array.from({ length: pageCount }, (_, index) => (
                <option key={index} value={index + 1}>{index + 1} / {pageCount}</option>
              ))}
            </select>
            <button className="toolbar-btn" disabled={page === pageCount} onClick={() => setPage(page + 1)}>
              下一页
            </button>
          </nav>
        )}
      </div>

      {scan && <ScanDialog progress={scan} onCancel={cancelScan} />}
      {pendingAction?.kind === 'move' && (
        <MoveDialog items={pendingAction.items} connectionId={connectionId} bucket={bucket}
          progress={progress} onClose={() => setPendingAction(null)}
          onConfirm={target => void execute({ kind: 'move', target })} />
      )}
      {pendingAction?.kind === 'delete' && (
        <DeleteDialog items={pendingAction.items} directory={bucket.name + '/' + currentPath}
          progress={progress} onClose={() => setPendingAction(null)}
          onConfirm={() => void execute({ kind: 'delete' })} />
      )}

      {/* 新建文件夹弹窗 */}
      {showNewFolderModal && (
        <div className="modal-overlay" onClick={() => setShowNewFolderModal(false)}>
          <div className="modal-content new-folder-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">新建文件夹</h3>
              <button className="modal-close-btn" onClick={() => setShowNewFolderModal(false)}>×</button>
            </div>
            <div className="modal-body">
              <div className="folder-icon-large">📁</div>
              <p className="modal-description">在当前位置创建一个新文件夹</p>
              <div className="form-group">
                <label className="form-label">文件夹名称</label>
                <input
                  type="text"
                  className="form-input"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="请输入文件夹名称"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCreateFolder();
                    if (e.key === 'Escape') setShowNewFolderModal(false);
                  }}
                />
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn btn-secondary" onClick={() => setShowNewFolderModal(false)}>取消</button>
              <button className="btn btn-primary" onClick={handleCreateFolder} disabled={!newFolderName.trim()}>
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 分享链接弹窗 */}
      {showShareModal && shareUrl && (
        <div className="modal-overlay" onClick={() => setShowShareModal(false)}>
          <div className="modal-content share-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">🔗 分享链接</h3>
              <button className="modal-close-btn" onClick={() => setShowShareModal(false)}>×</button>
            </div>
            <div className="modal-body">
              <div className="share-icon-large">🔗</div>
              <p className="share-description">
                链接已生成，有效期 <strong>24小时</strong>
              </p>
              <div className="share-url-wrapper">
                <label className="share-label">分享链接</label>
                <div className="share-url-container">
                  <input
                    type="text"
                    value={shareUrl}
                    readOnly
                    className="share-url-input"
                  />
                  <button onClick={copyShareUrl} className="copy-btn">
                    📋 复制
                  </button>
                </div>
              </div>
              <p className="share-hint">
                💡 提示：复制链接后发送给他人，对方可在24小时内访问该文件
              </p>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setShowShareModal(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default FileBrowser;
