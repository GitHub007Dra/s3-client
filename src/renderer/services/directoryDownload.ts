import type { FileItem, S3Object } from '../../shared/types';
import type { BatchIssue, BatchProgress } from './fileBatch';

export interface DownloadEntry {
  key: string;
  relativePath: string;
  size: number;
}

interface Options {
  prefix: string;
  items: readonly FileItem[];
  list: (folder: string) => Promise<Pick<S3Object, 'key' | 'size'>[]>;
  ensureDirectory: (relativePath: string) => Promise<void>;
  signal: AbortSignal;
  onProgress: (progress: BatchProgress) => void;
}

function message(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    : '无法读取目录或创建本地文件夹';
}

// 以浏览器当前目录为基准。每个选中的前缀只做一次无 Delimiter 的完整分页列举。
export async function prepareDirectoryDownload({
  prefix, items, list, ensureDirectory, signal, onProgress,
}: Options) {
  const entries = new Map<string, DownloadEntry>();
  const markers = new Set<string>();
  const issues: BatchIssue[] = [];
  const selected = new Set<string>();
  for (const { path, name, isFolder } of items) {
    if (!name || name.includes('/') || path !== prefix + name + (isFolder ? '/' : '') || selected.has(path)) {
      throw new Error('选择中有无效或重复的项目，请刷新后重新选择');
    }
    selected.add(path);
  }

  for (const [completed, item] of items.entries()) {
    signal.throwIfAborted();
    onProgress({ completed, total: items.length, name: item.name });
    try {
      const objects = item.isFolder ? await list(item.path) : [{ key: item.path, size: item.size ?? 0 }];
      signal.throwIfAborted();
      if (!objects.length) throw new Error('远端文件夹已不存在或没有可见对象');
      if (objects.some(obj => !obj.key.startsWith(item.path))) throw new Error('存储服务返回了范围外的对象');
      for (const { key, size } of objects) {
        const relativePath = key.slice(prefix.length);
        if (key.endsWith('/')) {
          if (size !== 0) {
            issues.push({ path: key, reason: '以 / 结尾的非空对象无法保存为本地文件', skipped: false });
          } else {
            markers.add(relativePath.slice(0, -1));
          }
        } else {
          entries.set(relativePath, { key, relativePath, size });
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      issues.push({ path: item.path, reason: message(error), skipped: false });
    }
  }

  // 普通父目录由写入器按需创建。若 S3 同时有 a 和 a/b，先保留目录，文件 a 走同名处理。
  for (const path of entries.keys()) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const folder = path.slice(0, i);
      if (entries.has(folder)) markers.add(folder);
    }
  }
  signal.throwIfAborted();
  let directories = 0;
  for (const path of markers) {
    try {
      await ensureDirectory(path);
      directories++;
    } catch (error) {
      issues.push({ path: prefix + path + '/', reason: message(error), skipped: false });
    }
    signal.throwIfAborted();
  }
  return { files: [...entries.values()], directories, issues };
}
