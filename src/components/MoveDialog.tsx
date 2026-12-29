import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDispatch } from 'react-redux';
import { ArrowUp, ChevronRight, Folder, FolderInput, HardDrive, X } from 'lucide-react';
import { ActionProgress } from './BatchActions';
import type { BatchProgress } from '../renderer/services/fileBatch';
import type { AppDispatch } from '../renderer/store';
import { S3Service } from '../renderer/services/modules';
import { toDirectoryItems } from '../renderer/services/modules/objects';
import { moveDestination } from '../shared/move';
import type { Bucket, FileItem } from '../shared/types';

interface MoveDialogProps {
  items: FileItem[];
  bucket: Bucket;
  connectionId: string;
  onClose: () => void;
  onConfirm: (targetDirectory: string) => void;
  progress: BatchProgress | null;
}

// S3 的连续斜杠表示空路径段，不能像本地文件系统一样归一化。
function parentOf(key: string) {
  const name = key.endsWith('/') ? key.slice(0, -1) : key;
  return name.slice(0, name.lastIndexOf('/') + 1);
}

function preventUpload(event: React.DragEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function errorText(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method 's3:[^']+': (?:Error: )?/, '') || fallback;
}

const PAGE_SIZE = 100;

export default function MoveDialog({ items, bucket, connectionId, onClose, onConfirm, progress }: MoveDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const dispatch = useDispatch<AppDispatch>();
  const service = useMemo(() => new S3Service(dispatch), [dispatch]);
  const first = items[0];
  const multiple = items.length > 1;
  const sourceDirectory = parentOf(first.path);
  const sourceFolders = useMemo(() => new Set(items.filter(item => item.isFolder).map(item => item.path)), [items]);
  const fileCount = items.length - sourceFolders.size;
  const [location, setLocation] = useState({ prefix: sourceDirectory });
  const { prefix } = location;
  const [folders, setFolders] = useState<FileItem[] | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [loadError, setLoadError] = useState('');
  const moving = progress !== null;

  const hint = useMemo(() => {
    if (prefix === sourceDirectory) return '请选择其他目录';
    for (const item of items) {
      try {
        moveDestination(item.path, prefix);
      } catch (error) {
        const reason = errorText(error, '请选择其他目录');
        return multiple ? `「${item.name || '(未命名)'}」${reason}` : reason;
      }
    }
    return '';
  }, [items, multiple, sourceDirectory, prefix]);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    let current = true;
    service.listObjects(connectionId, bucket.name, location.prefix).then(objects => {
      if (current) setFolders(toDirectoryItems(objects, location.prefix).filter(entry => entry.isFolder));
    }).catch(error => {
      if (current) setLoadError(errorText(error, '请检查连接后重试'));
    });
    return () => { current = false; };
  }, [service, connectionId, bucket.name, location]);

  const navigate = (next: string) => {
    setLocation({ prefix: next });
    setFolders(null);
    setLimit(PAGE_SIZE);
    setLoadError('');
  };

  return (
    <dialog
      ref={dialog}
      className="move-dialog file-operation-dialog"
      aria-labelledby="move-title"
      onCancel={event => {
        event.preventDefault();
        if (!moving) onClose();
      }}
      onDragEnter={preventUpload}
      onDragOver={preventUpload}
      onDragLeave={preventUpload}
      onDrop={preventUpload}
    >
      <header className="modal-header">
        <h2 className="modal-title" id="move-title">
          <FolderInput size={20} />移动{multiple ? ` ${items.length} 项` : first.isFolder ? '文件夹' : '文件'}
        </h2>
        <button className="modal-close-btn" aria-label="关闭" disabled={moving} onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className="move-content">
        <dl className="move-paths">
          {multiple && (
            <>
              <dt>已选项目</dt>
              <dd>
                {[
                  sourceFolders.size && `${sourceFolders.size} 个文件夹`,
                  fileCount && `${fileCount} 个文件`,
                ].filter(Boolean).join('、')}
                <div className="move-names">
                  {items.slice(0, 3).map(item => item.name || '(未命名)').join('、')}
                  {items.length > 3 && ` 等 ${items.length} 项`}
                </div>
              </dd>
            </>
          )}
          <dt>来源</dt>
          <dd>{bucket.name}/{multiple ? sourceDirectory : first.path}</dd>
          <dt>目标目录</dt>
          <dd>{bucket.name}/{prefix}</dd>
        </dl>
        <nav aria-label="选择目标目录">
          <button className="move-root" disabled={moving || !prefix} onClick={() => navigate('')}>
            <HardDrive size={15} />根目录
          </button>
          <button className="move-up" disabled={moving || !prefix} onClick={() => navigate(parentOf(prefix))}>
            <ArrowUp size={15} />上一级
          </button>
        </nav>
        <section className="move-folders" key={prefix} aria-label="子文件夹">
          {loadError ? (
            <div className="move-placeholder move-error" role="alert">
              加载目录失败，{loadError}
              <button className="btn btn-secondary" onClick={() => navigate(prefix)}>重试</button>
            </div>
          ) : folders === null ? (
            <p className="move-placeholder" role="status">正在加载目录…</p>
          ) : !folders.length ? (
            <p className="move-placeholder">此目录下没有子文件夹</p>
          ) : folders.slice(0, limit).map(folder => {
            // 列表只展示直接子目录，禁用源文件夹即可阻止进入其全部子目录。
            const blocked = sourceFolders.has(folder.path);
            return (
              <button
                key={folder.path}
                data-path={folder.path}
                className="move-folder"
                title={folder.path}
                disabled={moving || blocked}
                onClick={() => navigate(folder.path)}
              >
                <Folder size={16} />
                <span>{folder.name || '(未命名)'}</span>
                {blocked ? <small>源文件夹</small> : <ChevronRight size={15} />}
              </button>
            );
          })}
          {folders && folders.length > limit && (
            <button className="move-more" disabled={moving} onClick={() => setLimit(limit + PAGE_SIZE)}>
              显示更多文件夹（{limit} / {folders.length}）
            </button>
          )}
        </section>
        {progress ? (
          <ActionProgress progress={progress} label="移动" />
        ) : hint && prefix !== sourceDirectory ? (
          <p className="move-error" role="alert">{hint}</p>
        ) : (
          <p role="status">
            {hint || <>
              {sourceFolders.size > 0 && '文件夹及其内容将一起移动。'}
              {multiple ? '跳过同名项目，不会覆盖。' : '目标目录中已有同名项目时不会覆盖。'}
            </>}
          </p>
        )}
      </div>
      <footer>
        <button className="btn btn-secondary move-cancel" disabled={moving} onClick={onClose}>取消</button>
        <button className="btn btn-primary move-confirm" disabled={moving || !!hint || !folders} onClick={() => onConfirm(prefix)}>
          {moving ? '移动中…' : '移至此处'}
        </button>
      </footer>
    </dialog>
  );
}
