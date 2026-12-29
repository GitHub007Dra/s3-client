import React, { useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, Download, FileText, Folder, Trash2, X } from 'lucide-react';
import type { FileItem } from '../shared/types';
import type { BatchProgress, BatchResult, BatchIssue } from '../renderer/services/fileBatch';

export function ActionProgress({ progress, label }: { progress: BatchProgress; label: string }) {
  return (
    <div className="action-progress" role="status">
      <span>已处理 {progress.completed} / {progress.total} 项</span>
      <span title={progress.name}>{progress.name}</span>
      <progress aria-label={label + '进度'} max={progress.total} value={progress.completed} />
      <small>正在{label}，请勿关闭应用。</small>
    </div>
  );
}

interface DeleteDialogProps {
  items: FileItem[];
  directory: string;
  progress: BatchProgress | null;
  onClose: () => void;
  onConfirm: () => void;
}

function preventUpload(event: React.DragEvent) {
  event.preventDefault();
  event.stopPropagation();
}

export function ScanDialog({ progress, onCancel }: { progress: BatchProgress; onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} className="file-operation-dialog" aria-labelledby="download-title"
      onCancel={event => { event.preventDefault(); onCancel(); }}
      onDragOver={preventUpload} onDragEnter={preventUpload} onDragLeave={preventUpload} onDrop={preventUpload}>
      <header className="modal-header">
        <h2 className="modal-title" id="download-title"><Download size={20} />正在准备下载</h2>
      </header>
      <div className="move-content">
        <ActionProgress progress={progress} label="扫描" />
      </div>
      <footer>
        <button className="btn btn-secondary" onClick={onCancel}>取消扫描</button>
      </footer>
    </dialog>
  );
}

export function DeleteDialog({ items, directory, progress, onClose, onConfirm }: DeleteDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [limit, setLimit] = useState(50);
  const folders = items.filter(item => item.isFolder).length;
  const summary = [
    folders && folders + ' 个文件夹',
    items.length > folders && (items.length - folders) + ' 个文件',
  ].filter(Boolean).join('、');

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} className="file-operation-dialog delete-dialog" aria-labelledby="delete-title"
      aria-describedby="delete-warning"
      onCancel={event => {
        event.preventDefault();
        if (!progress) onClose();
      }}
      onDragOver={preventUpload}
      onDragEnter={preventUpload}
      onDragLeave={preventUpload}
      onDrop={preventUpload}
    >
      <header className="modal-header">
        <h2 className="modal-title" id="delete-title"><Trash2 size={20} />删除 {summary}？</h2>
        <button className="modal-close-btn" aria-label="关闭" disabled={!!progress} onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className="delete-content">
        <p>所在目录 <bdi>{directory}</bdi></p>
        <ul aria-label="待删除的项目">
          {items.slice(0, limit).map(item => (
            <li key={item.path}>
              {item.isFolder ? <Folder size={16} /> : <FileText size={16} />}
              <bdi>{item.name || '(未命名)'}{item.isFolder && '/'}</bdi>
            </li>
          ))}
          {items.length > limit && (
            <li><button disabled={!!progress} onClick={() => setLimit(limit + 50)}>
              显示更多（{limit} / {items.length}）
            </button></li>
          )}
        </ul>
        <p id="delete-warning">
          {folders > 0 && '所选文件夹中的全部内容也会删除。'}此操作无法在应用内撤销。
        </p>
        {progress && <ActionProgress progress={progress} label="删除" />}
      </div>
      <footer>
        <button className="btn btn-secondary delete-cancel" disabled={!!progress} onClick={onClose}>取消</button>
        <button className="btn delete-confirm" disabled={!!progress} onClick={onConfirm}>
          {progress ? '删除中…' : '确认删除 ' + items.length + ' 项'}
        </button>
      </footer>
    </dialog>
  );
}

export type OperationNotice = BatchResult | {
  kind: 'download'; count: number; directories: number; issues: BatchIssue[];
};

interface ResultProps {
  result: OperationNotice;
  bucket: string;
  onOpen: (path: string) => void;
  onClose: () => void;
}

function describeResult(result: OperationNotice, bucket: string) {
  if (result.kind === 'download') {
    return [
      result.count && `已将 ${result.count} 个文件加入下载队列`,
      !result.count && result.directories && `已在本地准备好 ${result.directories} 个文件夹`,
      result.issues.length && `有 ${result.issues.length} 项未能准备下载`,
    ].filter(Boolean).join('，');
  }
  const { kind, succeeded, issues, target, singleName, movedObjects } = result;
  const skipped = issues.filter(issue => issue.skipped).length;
  const failed = issues.length - skipped;
  const operation = kind === 'move' ? '移动' : '删除';
  const label = singleName && !issues.length ? '「' + singleName + '」' : succeeded + ' 项';
  return [
    succeeded && '已' + operation + ' ' + label +
      (target !== undefined ? ' 至 ' + bucket + '/' + target : '') +
      (movedObjects > succeeded ? '（共 ' + movedObjects + ' 个对象）' : ''),
    skipped && '跳过 ' + skipped + ' 个同名项目',
    failed && operation + '失败 ' + failed + ' 项',
  ].filter(Boolean).join('，');
}

export function BatchNotice({ result, bucket, onOpen, onClose }: ResultProps) {
  const [limit, setLimit] = useState(50);
  const status = describeResult(result, bucket);
  const { issues } = result;
  const target = result.kind === 'move' && result.succeeded > 0 ? result.target : undefined;
  const failed = issues.some(issue => !issue.skipped);

  return (
    <div className="batch-result">
      <div className="batch-summary">
        {issues.length ? <CircleAlert size={16} /> : <CircleCheck size={16} />}
        <span role="status" title={status}>{status}</span>
        {target !== undefined && (
          <button className="batch-result-open" onClick={() => onOpen(target)}>打开目标目录</button>
        )}
        <button className="batch-result-close" aria-label="关闭操作提示" onClick={onClose}><X size={15} /></button>
      </div>
      {issues.length > 0 && (
        <details open={issues.length === 1}>
          <summary>查看未完成的 {issues.length} 项{failed && '，请核对实际内容后再操作'}</summary>
          <ul>
            {issues.slice(0, limit).map(issue => (
              <li key={issue.path}><bdi>{issue.path}</bdi> — {issue.reason}</li>
            ))}
          </ul>
          {issues.length > limit && <button onClick={() => setLimit(limit + 50)}>显示更多</button>}
        </details>
      )}
    </div>
  );
}
