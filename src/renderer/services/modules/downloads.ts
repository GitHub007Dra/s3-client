import type { DownloadClient } from '../s3Bridge';
import type { DownloadEntry } from '../directoryDownload';
import type { AppDispatch } from '../../store';
import {
  addTransferTask,
  addTransferTasks,
  updateTransferTask,
  type TransferTask,
} from '../../store/slices/transfersSlice';
import { StorageService } from '../storageService';
import { TransferMeter } from '../transferMeter';

const CHUNK_SIZE = 1024 * 1024;
const MAX_DOWNLOADS = 2;
const RETRYABLE = /RequestTimeTooSkewed|time difference|clock settings|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|socket hang up|network error|timeout/i;

interface Destination {
  etag?: string;
  total?: number;
  written: number;
}

interface QueuedDownload {
  service: DownloadsService;
  task: TransferTask;
  resolve: (task: TransferTask) => void;
  reject: (error: unknown) => void;
}

function createDownload(
  connectionId: string, bucket: string, key: string, fileName: string, total = 0,
): TransferTask {
  return {
    id: crypto.randomUUID(), type: 'download', fileName, key, bucket, connectionId,
    status: 'pending', progress: 0, speed: 0, transferred: 0, total, chunks: [],
    resumable: true, createdAt: new Date(), updatedAt: new Date(),
  };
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

// 只有 commit 会替换选定的文件。取消和失败时必须丢弃临时内容。
async function discard(id: string) {
  try {
    await window.downloads.abort(id);
  } catch (error) {
    console.warn('无法释放下载写入流', error);
  }
}

export class DownloadsService {
  private s3ClientManager: DownloadClient;
  private dispatch: AppDispatch;
  // 文件浏览器和传输面板各自创建服务实例。
  private static waiting = new Map<string, QueuedDownload>();
  private static running = new Map<string, { controller: AbortController; cancelled: boolean; committing: boolean }>();
  private static destinations = new Map<string, Destination>();
  // 目录授权只留在本次会话，失败和暂停任务在重试时继续使用它。
  private static directories = new Map<string, { token: string; remaining: number }>();

  constructor(s3ClientManager: DownloadClient, dispatch: AppDispatch) {
    this.s3ClientManager = s3ClientManager;
    this.dispatch = dispatch;
  }

  async downloadFile(
    connectionId: string, bucket: string, key: string, fileName: string
  ): Promise<TransferTask> {
    const task = createDownload(connectionId, bucket, key, fileName);
    this.dispatch(addTransferTask(task));
    return this.schedule(task);
  }

  async downloadToDirectory(
    connectionId: string, bucket: string, token: string,
    files: readonly DownloadEntry[],
  ): Promise<void> {
    if (!files.length) return window.downloads.releaseDirectory(token);
    const tasks = files.map(({ key, relativePath, size }) => ({
      ...createDownload(connectionId, bucket, key, relativePath.slice(relativePath.lastIndexOf('/') + 1), size),
      relativePath,
    }));
    const directory = { token, remaining: tasks.length };
    // 只为整个批次创建一个等待完成的 Promise，单项错误在传输中心显示。
    return new Promise<void>(resolve => {
      let pending = tasks.length;
      const settle = () => { if (--pending === 0) resolve(); };
      for (const task of tasks) {
        DownloadsService.directories.set(task.id, directory);
        DownloadsService.waiting.set(task.id, { service: this, task, resolve: settle, reject: settle });
      }
      this.dispatch(addTransferTasks(tasks));
      DownloadsService.pump();
    });
  }

  async resumeDownload(task: TransferTask): Promise<TransferTask> {
    if (DownloadsService.running.has(task.id) || DownloadsService.waiting.has(task.id)) {
      throw new Error('下载已在进行中');
    }
    this.dispatch(updateTransferTask({ id: task.id, status: 'pending', error: undefined }));
    return this.schedule(task);
  }

  private schedule(task: TransferTask) {
    return new Promise<TransferTask>((resolve, reject) => {
      DownloadsService.waiting.set(task.id, { service: this, task, resolve, reject });
      DownloadsService.pump();
    });
  }

  private static pump() {
    while (DownloadsService.running.size < MAX_DOWNLOADS) {
      const next = DownloadsService.waiting.values().next().value;
      if (!next) break;
      DownloadsService.waiting.delete(next.task.id);
      void next.service.run(next.task).then(next.resolve, next.reject).finally(DownloadsService.pump);
    }
  }

  private static async releaseDirectory(id: string) {
    const directory = DownloadsService.directories.get(id);
    if (!directory) return;
    DownloadsService.directories.delete(id);
    if (--directory.remaining === 0) {
      try {
        await window.downloads.releaseDirectory(directory.token);
      } catch (error) {
        console.warn('无法释放下载目录', error);
      }
    }
  }

  private async run(original: TransferTask): Promise<TransferTask> {
    const { id, connectionId, bucket, key } = original;
    if (DownloadsService.running.has(id)) throw new Error('下载已在进行中');
    const run = { controller: new AbortController(), cancelled: false, committing: false };
    const { signal } = run.controller;
    DownloadsService.running.set(id, run);
    const directory = DownloadsService.directories.get(id);
    let destination = DownloadsService.destinations.get(id);
    let dismissed = false;
    let task: TransferTask = { ...original, speed: 0, error: undefined, committing: false };
    let meter: TransferMeter | undefined;

    try {
      if (directory) this.dispatch(updateTransferTask({ id, status: 'downloading' }));
      if (!destination) {
        const path = task.relativePath ?? '';
        if (directory && !path) throw new Error('下载任务缺少相对路径');
        const fileName = directory
          ? await window.downloads.beginInDirectory(id, directory.token, path)
          : await window.downloads.begin(id, task.fileName);
        if (fileName === null) {
          signal.throwIfAborted();
          if (directory) {
            task = { ...task, status: 'skipped', progress: 0, transferred: 0, chunks: [], updatedAt: new Date() };
            StorageService.removeTransferTask(id);
            this.dispatch(updateTransferTask(task));
            return task;
          }
          dismissed = true;
          throw new DOMException('已取消选择保存位置', 'AbortError');
        }
        // begin 成功后主进程已有临时文件，HEAD 失败或取消也需通过任务 ID 释放。
        destination = { written: 0 };
        DownloadsService.destinations.set(id, destination);
        const relativePath = directory ? path.slice(0, path.lastIndexOf('/') + 1) + fileName : undefined;
        if (fileName !== task.fileName || relativePath !== task.relativePath) {
          task = { ...task, fileName, relativePath };
          this.dispatch(updateTransferTask({ id, fileName, relativePath }));
        }
      }
      signal.throwIfAborted();
      const info = await retry(() => this.s3ClientManager.headObject(connectionId, bucket, key), signal);
      signal.throwIfAborted();
      const total = info.ContentLength;
      if (!Number.isSafeInteger(total) || total < 0) throw new Error('无法确定远端文件大小');

      // 只有本次会话中、仍能核对远端版本的临时文件才能续传。
      if (destination.written && (!info.ETag || destination.etag !== info.ETag ||
        destination.total !== total || destination.written !== task.transferred)) {
        await window.downloads.reset(id);
        destination.written = 0;
      }
      destination.etag = info.ETag;
      destination.total = total;
      const start = destination.written;
      task = {
        ...task, status: 'downloading', total, transferred: start,
        progress: total ? start / total * 100 : 0, chunks: start ? task.chunks : [],
        resumedFrom: start, updatedAt: new Date(),
      };
      signal.throwIfAborted();
      this.dispatch(updateTransferTask(task));
      // 重启时没有临时流，恢复入口会重新下载。
      StorageService.saveTransferTask({ ...task, chunks: [], status: 'paused' });

      // 网络接收进度仅用于显示，断点和持久化记录只计入校验并写入成功的块。
      meter = new TransferMeter(start, total, sample => {
        if (!signal.aborted && DownloadsService.running.get(id) === run) {
          this.dispatch(updateTransferTask({ id, ...sample }));
        }
      });
      const chunks = [...task.chunks];
      while (destination.written < total) {
        const position = destination.written;
        const end = Math.min(position + CHUNK_SIZE, total) - 1;
        const length = end - position + 1;
        const range = `bytes=${position}-${end}`;
        const ifMatch = destination.etag;
        const response = await retry(() => this.s3ClientManager.getObject(
          connectionId, bucket, key, range, {
            signal, ifMatch,
            onProgress: loaded => {
              if (signal.aborted || DownloadsService.running.get(id) !== run) return;
              meter?.update(position + Math.min(loaded, length));
            },
          }
        ), signal);
        signal.throwIfAborted();

        if (ifMatch && response.ETag && response.ETag !== ifMatch) {
          throw new Error('下载过程中远端文件已变更，请重新下载');
        }
        destination.etag ??= response.ETag;
        if (!destination.etag && total > CHUNK_SIZE) {
          throw new Error('远端未提供 ETag，无法验证分块下载的一致性');
        }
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
        await window.downloads.write(id, position, data);
        destination.written += data.byteLength;

        const transferred = destination.written;
        meter.update(transferred);
        chunks.push({
          partNumber: chunks.length + 1, size: length, transferred: length,
          etag: destination.etag, status: 'completed',
        });
        task = {
          ...task, chunks, transferred, progress: transferred / total * 100,
          updatedAt: new Date(),
        };
        signal.throwIfAborted();
      }

      signal.throwIfAborted();
      // 原子替换一旦提交给主进程便不能撤销，避免此时误报“已取消”。
      run.committing = true;
      meter.stop();
      this.dispatch(updateTransferTask({ id, committing: true, transferred: total, progress: 100, speed: 0 }));
      await window.downloads.commit(id, total);
      DownloadsService.destinations.delete(id);
      StorageService.removeTransferTask(id);
      task = { ...task, status: 'completed', progress: 100, speed: 0, updatedAt: new Date() };
      this.dispatch(updateTransferTask(task));
      return task;
    } catch (error) {
      meter?.stop();
      const cancelled = run.cancelled || (dismissed && original.status === 'pending');
      const paused = !cancelled && (signal.aborted || dismissed);
      if (!paused && destination) {
        DownloadsService.destinations.delete(id);
        await discard(id);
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
      if (task.status === 'completed' || task.status === 'skipped' || task.status === 'cancelled') {
        await DownloadsService.releaseDirectory(id);
      }
    }
  }

  pauseDownload(taskId: string): void {
    const run = DownloadsService.running.get(taskId);
    if (run && !run.committing) run.controller.abort();
  }

  cancelDownload(taskId: string): boolean {
    const run = DownloadsService.running.get(taskId);
    if (run?.committing) return false;
    if (run) {
      run.cancelled = true;
      run.controller.abort();
      return true;
    }
    if (DownloadsService.destinations.delete(taskId)) void discard(taskId);
    const queued = DownloadsService.waiting.get(taskId);
    if (queued) {
      DownloadsService.waiting.delete(taskId);
      this.dispatch(updateTransferTask({ id: taskId, status: 'cancelled', error: undefined, speed: 0 }));
      queued.reject(new DOMException('下载已停止', 'AbortError'));
    }
    void DownloadsService.releaseDirectory(taskId);
    StorageService.removeTransferTask(taskId);
    return true;
  }
}
