import type { DownloadClient } from '../s3Bridge';
import type { AppDispatch } from '../../store';
import {
  addTransferTask,
  updateTransferTask,
  type TransferTask,
} from '../../store/slices/transfersSlice';
import { StorageService } from '../storageService';

declare global {
  interface Window {
    showSaveFilePicker(options?: { suggestedName?: string }): Promise<FileSystemFileHandle>;
  }
}

const CHUNK_SIZE = 1024 * 1024;
const RETRYABLE = /RequestTimeTooSkewed|time difference|clock settings|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|socket hang up|network error|timeout/i;

interface Destination {
  handle: FileSystemFileHandle;
  writable: FileSystemWritableFileStream;
  etag?: string;
  total: number;
  written: number;
}

async function retry<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal.throwIfAborted();
      const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
      if (attempt >= 3 || !RETRYABLE.test(`${code} ${error}`)) throw error;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(finish, 1000 * (attempt + 1));
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        }
        signal.addEventListener('abort', finish, { once: true });
      });
    }
  }
}

// close() 会把临时文件提交到目标路径。取消和失败时必须丢弃临时内容。
async function discard(destination: Destination) {
  try {
    await destination.writable.abort();
  } catch (error) {
    console.warn('无法释放下载写入流', error);
  }
}

export class DownloadsService {
  private s3ClientManager: DownloadClient;
  private dispatch: AppDispatch;
  // 文件浏览器和传输面板各自创建服务实例。
  private static running = new Map<string, { controller: AbortController; cancelled: boolean }>();
  private static destinations = new Map<string, Destination>();

  constructor(s3ClientManager: DownloadClient, dispatch: AppDispatch) {
    this.s3ClientManager = s3ClientManager;
    this.dispatch = dispatch;
  }

  async downloadFile(
    connectionId: string, bucket: string, key: string, fileName: string
  ): Promise<TransferTask> {
    const task: TransferTask = {
      id: crypto.randomUUID(),
      type: 'download',
      fileName, key, bucket, connectionId,
      status: 'pending',
      progress: 0, speed: 0, transferred: 0, total: 0, chunks: [],
      resumable: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.dispatch(addTransferTask(task));
    return this.run(task);
  }

  async resumeDownload(task: TransferTask, fileHandle?: FileSystemFileHandle): Promise<TransferTask> {
    return this.run(task, fileHandle);
  }

  private async run(original: TransferTask, fileHandle?: FileSystemFileHandle): Promise<TransferTask> {
    const { id, connectionId, bucket, key } = original;
    if (DownloadsService.running.has(id)) throw new Error('下载已在进行中');
    const run = { controller: new AbortController(), cancelled: false };
    const { signal } = run.controller;
    DownloadsService.running.set(id, run);
    let destination = DownloadsService.destinations.get(id);
    let picking = false;
    let task: TransferTask = { ...original, speed: 0, error: undefined };

    try {
      // 在用户点击的调用栈内打开选择器，避免 HEAD 请求耗尽临时用户激活时间。
      let handle = fileHandle ?? destination?.handle;
      if (!handle) {
        picking = true;
        handle = await window.showSaveFilePicker({ suggestedName: task.fileName });
        picking = false;
      }
      signal.throwIfAborted();
      const info = await retry(() => this.s3ClientManager.headObject(connectionId, bucket, key), signal);
      signal.throwIfAborted();
      const total = info.ContentLength;
      if (!Number.isSafeInteger(total) || total < 0) throw new Error('无法确定远端文件大小');

      // 只有本次会话中仍打开的同一写入流，才含有可验证的已下载前缀。
      // 重启、重新选文件、对象变化或没有可核对的 ETag 时，从零开始。
      if (destination && (fileHandle || !info.ETag || destination.etag !== info.ETag ||
        destination.total !== total || destination.written !== task.transferred)) {
        DownloadsService.destinations.delete(id);
        await discard(destination);
        destination = undefined;
      }
      signal.throwIfAborted();
      if (!destination) {
        const writable = await handle.createWritable({ keepExistingData: false });
        destination = { handle, writable, etag: info.ETag, total, written: 0 };
        DownloadsService.destinations.set(id, destination);
      }

      const start = destination.written;
      const started = Date.now();
      task = {
        ...task, status: 'downloading', total, transferred: start,
        progress: total ? start / total * 100 : 0, chunks: start ? task.chunks : [],
        resumedFrom: start, updatedAt: new Date(),
      };
      signal.throwIfAborted();
      this.dispatch(updateTransferTask(task));
      // 重启时没有临时流，恢复入口会重新下载。
      StorageService.saveTransferTask({ ...task, chunks: [], status: 'paused' });

      // 每块只更新进度。分块列表在暂停、失败或完成时再交给 Redux，避免逐块复制整个数组。
      const chunks = [...task.chunks];
      while (destination.written < total) {
        const position = destination.written;
        const end = Math.min(position + CHUNK_SIZE, total) - 1;
        const range = `bytes=${position}-${end}`;
        const ifMatch = destination.etag;
        const response = await retry(() => this.s3ClientManager.getObject(
          connectionId, bucket, key, range, { signal, ifMatch }
        ), signal);
        signal.throwIfAborted();

        if (ifMatch && response.ETag && response.ETag !== ifMatch) {
          throw new Error('下载过程中远端文件已变更，请重新下载');
        }
        destination.etag ??= response.ETag;
        if (!destination.etag && total > CHUNK_SIZE) {
          throw new Error('远端未提供 ETag，无法验证分块下载的一致性');
        }
        const length = end - position + 1;
        const partial = length < total;
        const expectedRange = `bytes ${position}-${end}/${total}`;
        if ((partial && (response.$metadata.httpStatusCode !== 206 || !response.ContentRange)) ||
          (response.ContentRange && response.ContentRange !== expectedRange) ||
          (response.ContentLength !== undefined && response.ContentLength !== length)) {
          throw new Error('远端返回的下载范围或长度与请求不符');
        }
        if (!response.Body) throw new Error('下载响应缺少文件内容');
        const data = await response.Body.transformToByteArray();
        signal.throwIfAborted();
        if (data.byteLength !== length) throw new Error('下载分块实际长度与请求不符');
        await destination.writable.write({ type: 'write', position, data: new Uint8Array(data) });
        destination.written += data.byteLength;

        const transferred = destination.written;
        const elapsed = Date.now() - started;
        chunks.push({
          partNumber: chunks.length + 1, size: length, transferred: length,
          etag: destination.etag, status: 'completed',
        });
        task = {
          ...task, chunks, transferred, progress: transferred / total * 100,
          speed: elapsed > 0 ? (transferred - start) * 1000 / elapsed : 0,
          updatedAt: new Date(),
        };
        signal.throwIfAborted();
        this.dispatch(updateTransferTask({
          id, transferred, progress: task.progress, speed: task.speed,
        }));
      }

      signal.throwIfAborted();
      await destination.writable.close();
      DownloadsService.destinations.delete(id);
      StorageService.removeTransferTask(id);
      task = { ...task, status: 'completed', progress: 100, speed: 0, updatedAt: new Date() };
      this.dispatch(updateTransferTask(task));
      return task;
    } catch (error) {
      const dismissed = picking && error instanceof Error && error.name === 'AbortError';
      const cancelled = run.cancelled || (dismissed && original.status === 'pending');
      const paused = !cancelled && (signal.aborted || dismissed);
      if (!paused && destination) {
        DownloadsService.destinations.delete(id);
        await discard(destination);
      }
      task = {
        ...task,
        status: cancelled ? 'cancelled' : paused ? 'paused' : 'failed',
        error: cancelled || paused ? undefined : error instanceof Error ? error.message : '下载失败',
        speed: 0, updatedAt: new Date(),
      };
      if (cancelled) StorageService.removeTransferTask(id);
      else StorageService.saveTransferTask({ ...task, chunks: [] });
      this.dispatch(updateTransferTask(task));
      if (cancelled || paused) throw new DOMException('下载已停止', 'AbortError');
      throw error;
    } finally {
      DownloadsService.running.delete(id);
    }
  }

  pauseDownload(taskId: string): void {
    DownloadsService.running.get(taskId)?.controller.abort();
  }

  cancelDownload(taskId: string): void {
    const run = DownloadsService.running.get(taskId);
    if (run) {
      run.cancelled = true;
      run.controller.abort();
      return;
    }
    const destination = DownloadsService.destinations.get(taskId);
    if (destination) {
      DownloadsService.destinations.delete(taskId);
      void discard(destination);
    }
    StorageService.removeTransferTask(taskId);
  }

  getDownloadHandle(taskId: string) {
    return DownloadsService.destinations.get(taskId);
  }
}
