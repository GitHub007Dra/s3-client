import type { UploadClient } from '../s3Bridge';
import type { AppDispatch } from '../../store';
import {
  addTransferTask,
  updateTransferTask,
  type TransferTask,
} from '../../store/slices/transfersSlice';
import { StorageService } from '../storageService';

export class UploadsService {
  private client: UploadClient;
  private dispatch: AppDispatch;
  // 传输中心可以从另一个服务实例暂停、取消或重试同一任务。
  private static running = new Map<string, { controller: AbortController; cancelled: boolean }>();
  private static files = new Map<string, File>();

  constructor(client: UploadClient, dispatch: AppDispatch) {
    this.client = client;
    this.dispatch = dispatch;
  }

  async uploadFile(file: File, connectionId: string, bucket: string, key: string): Promise<TransferTask> {
    return this.run({
      id: crypto.randomUUID(),
      type: 'upload',
      fileName: file.name,
      key, bucket, connectionId,
      status: 'uploading', progress: 0, speed: 0, transferred: 0,
      total: file.size, chunks: [], resumable: true,
      createdAt: new Date(), updatedAt: new Date(),
    }, file);
  }

  // SDK 不会复用中断的分片会话，重试时保留任务 ID 并从头上传。
  async restartUpload(task: TransferTask, file: File): Promise<TransferTask> {
    if (file.name !== task.fileName || file.size !== task.total) {
      throw new Error('重新选择的文件名或大小与原文件不符');
    }
    return this.run({
      ...task,
      status: 'uploading', progress: 0, speed: 0, transferred: 0,
      chunks: [], resumedFrom: 0, error: undefined, updatedAt: new Date(),
    }, file);
  }

  private async run(initial: TransferTask, file: File): Promise<TransferTask> {
    const { id, connectionId, bucket, key, total } = initial;
    if (UploadsService.running.has(id)) throw new Error('上传已在进行中');
    const run = { controller: new AbortController(), cancelled: false };
    const { signal } = run.controller;
    UploadsService.running.set(id, run);
    UploadsService.files.set(id, file);
    let task = initial;
    let lastUpdate = Date.now();
    this.dispatch(addTransferTask(task));
    StorageService.saveTransferTask({ ...task, status: 'paused' });

    try {
      const response = await this.client.upload(connectionId, bucket, key, file, signal, (loaded) => {
        // 已中断或已被新一轮上传替换的回调不能覆盖新状态。
        if (signal.aborted || UploadsService.running.get(id) !== run) return;
        const now = Date.now();
        const elapsed = now - lastUpdate;
        const transferred = Math.min(total, Math.max(task.transferred, loaded));
        task = {
          ...task, transferred, progress: total ? transferred / total * 100 : 0,
          speed: elapsed > 0 ? (transferred - task.transferred) * 1000 / elapsed : 0,
          updatedAt: new Date(),
        };
        lastUpdate = now;
        this.dispatch(updateTransferTask({
          id, transferred, progress: task.progress, speed: task.speed,
        }));
      });
      signal.throwIfAborted();
      task = {
        ...task, status: 'completed', progress: 100, transferred: total, speed: 0,
        chunks: [{
          partNumber: 1, size: total, etag: response.ETag,
          transferred: total, status: 'completed',
        }],
        updatedAt: new Date(),
      };
      UploadsService.files.delete(id);
      StorageService.removeTransferTask(id);
      this.dispatch(updateTransferTask(task));
      return task;
    } catch (error) {
      task = {
        ...task,
        status: run.cancelled ? 'cancelled' : signal.aborted ? 'paused' : 'failed',
        error: signal.aborted ? undefined : error instanceof Error ? error.message : '上传失败',
        speed: 0, updatedAt: new Date(),
      };
      // 被移动或已修改的本地文件不能继续复用，否则每次重试都会再次失败。
      if (task.error && /请重新选择|ENOENT|EACCES|EPERM/.test(task.error)) {
        UploadsService.files.delete(id);
      }
      if (run.cancelled) StorageService.removeTransferTask(id);
      else StorageService.saveTransferTask(task);
      this.dispatch(updateTransferTask(task));
      if (signal.aborted) throw new DOMException('上传已停止', 'AbortError');
      throw error;
    } finally {
      UploadsService.running.delete(id);
    }
  }

  pauseUpload(taskId: string): void {
    UploadsService.running.get(taskId)?.controller.abort();
  }

  cancelUpload(taskId: string): void {
    const run = UploadsService.running.get(taskId);
    if (run) {
      run.cancelled = true;
      run.controller.abort();
    }
    UploadsService.files.delete(taskId);
    StorageService.removeTransferTask(taskId);
  }

  getUploadFile(taskId: string): File | undefined {
    return UploadsService.files.get(taskId);
  }
}
