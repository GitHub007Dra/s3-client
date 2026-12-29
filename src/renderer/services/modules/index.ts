// 模块导出
export { BucketsService } from './buckets';
export { ObjectsService } from './objects';
export { UploadsService } from './uploads';
export { DownloadsService } from './downloads';
export { ConnectionsService } from './connections';

import { s3 } from '../s3Bridge';
import { forgetDownloads } from '../localDownloads';
import type { ConnectionConfig, S3Bucket, S3Object, PresignedUrl, TransferTask, FileItem } from '../../../shared/types';
import { prepareDirectoryDownload } from '../directoryDownload';
import type { BatchProgress } from '../fileBatch';
import type { AppDispatch } from '../../store';
import {
  removeTransferTask,
  cancelTransferTask,
} from '../../store/slices/transfersSlice';
import { BucketsService } from './buckets';
import { ObjectsService } from './objects';
import { UploadsService } from './uploads';
import { DownloadsService } from './downloads';
import { ConnectionsService } from './connections';

/**
 * S3 服务统一入口
 * 整合所有模块，提供统一的API
 */
export class S3Service {
  private dispatch: AppDispatch;
  private bucketsService: BucketsService;
  private objectsService: ObjectsService;
  private uploadsService: UploadsService;
  private downloadsService: DownloadsService;
  private connectionsService: ConnectionsService;

  constructor(dispatch: AppDispatch) {
    this.dispatch = dispatch;

    // 初始化所有子服务
    this.bucketsService = new BucketsService(s3);
    this.objectsService = new ObjectsService(s3);
    this.uploadsService = new UploadsService(s3, dispatch);
    this.downloadsService = new DownloadsService(s3, dispatch);
    this.connectionsService = new ConnectionsService(this.bucketsService, dispatch);
  }

  // ==================== 存储桶操作 ====================
  
  async testConnection(config: ConnectionConfig): Promise<boolean> {
    return this.bucketsService.testConnection(config);
  }

  async connect(config: ConnectionConfig): Promise<void> {
    return this.bucketsService.connect(config);
  }

  disconnect(connectionId: string): void {
    return this.bucketsService.disconnect(connectionId);
  }

  async listBuckets(connectionId: string): Promise<S3Bucket[]> {
    return this.bucketsService.listBuckets(connectionId);
  }

  // ==================== 对象操作 ====================

  async listObjects(connectionId: string, bucket: string, prefix?: string): Promise<S3Object[]> {
    return this.objectsService.listObjects(connectionId, bucket, prefix);
  }

  async headObject(connectionId: string, bucket: string, key: string) {
    return this.objectsService.headObject(connectionId, bucket, key);
  }

  async putObject(connectionId: string, bucket: string, key: string, data: Uint8Array) {
    return this.objectsService.putObject(connectionId, bucket, key, data);
  }

  async deleteObject(connectionId: string, bucket: string, key: string): Promise<void> {
    return this.objectsService.deleteObject(connectionId, bucket, key);
  }

  moveObject(connectionId: string, bucket: string, sourceKey: string, destinationKey: string) {
    return this.objectsService.moveObject(connectionId, bucket, sourceKey, destinationKey);
  }

  async deleteFolder(connectionId: string, bucket: string, prefix: string): Promise<void> {
    return this.objectsService.deleteFolder(connectionId, bucket, prefix);
  }

  async createFolder(connectionId: string, bucket: string, key: string): Promise<void> {
    return this.objectsService.createFolder(connectionId, bucket, key);
  }

  async getPresignedUrl(connectionId: string, bucket: string, key: string, expiresIn: number): Promise<PresignedUrl> {
    return this.objectsService.getPresignedUrl(connectionId, bucket, key, expiresIn);
  }

  // ==================== 上传操作 ====================

  async uploadFile(file: File, connectionId: string, bucket: string, key: string): Promise<TransferTask> {
    return this.uploadsService.uploadFile(file, connectionId, bucket, key);
  }

  pauseUpload(taskId: string): void {
    return this.uploadsService.pauseUpload(taskId);
  }

  cancelUpload(taskId: string): void {
    return this.uploadsService.cancelUpload(taskId);
  }

  getUploadFile(taskId: string): File | undefined {
    return this.uploadsService.getUploadFile(taskId);
  }

  // ==================== 下载操作 ====================

  async downloadSelection(
    connectionId: string, bucket: string, prefix: string, items: readonly FileItem[],
    signal: AbortSignal, onProgress: (value: BatchProgress) => void,
  ) {
    const token = await window.downloads.chooseDirectory();
    if (!token) return null;
    let queued = false;
    try {
      const { files, directories, issues } = await prepareDirectoryDownload({
        prefix, items, signal, onProgress,
        list: folder => s3.listObjects(connectionId, bucket, folder),
        ensureDirectory: path => window.downloads.ensureDirectory(token, path),
      });
      signal.throwIfAborted();
      if (files.length) {
        // 交给队列后，由任务管理目录授权的生命周期，包括暂停和失败重试。
        const completion = this.downloadsService.downloadToDirectory(connectionId, bucket, token, files);
        queued = true;
        void completion.catch(error => alert(error instanceof Error ? error.message : '无法启动下载队列'));
      }
      return { count: files.length, directories, issues };
    } finally {
      if (!queued) await window.downloads.releaseDirectory(token);
    }
  }

  async downloadFile(connectionId: string, bucket: string, key: string, fileName: string): Promise<TransferTask> {
    return this.downloadsService.downloadFile(connectionId, bucket, key, fileName);
  }

  pauseDownload(taskId: string): void {
    return this.downloadsService.pauseDownload(taskId);
  }

  cancelDownload(taskId: string): void {
    this.downloadsService.cancelDownload(taskId);
  }

  // ==================== 连接管理 ====================

  async manageConnections(configs: ConnectionConfig[]): Promise<void> {
    return this.connectionsService.manageConnections(configs);
  }

  // ==================== 传输控制 ====================

  /**
   * 暂停传输任务
   */
  pauseTransfer(taskId: string): void {
    // 暂停上传或下载
    this.uploadsService.pauseUpload(taskId);
    this.downloadsService.pauseDownload(taskId);
    // 等写入流或上传真正暂停后再显示“继续”，防止同一任务同时启动两次。
  }

  /**
   * 取消传输任务
   */
  cancelTransfer(taskId: string): void {
    // 取消上传或下载
    if (!this.downloadsService.cancelDownload(taskId)) return;
    this.uploadsService.cancelUpload(taskId);
    this.dispatch(cancelTransferTask(taskId));
  }

  removeTransfer(taskId: string): void {
    if (!this.downloadsService.cancelDownload(taskId)) return;
    this.uploadsService.cancelUpload(taskId);
    forgetDownloads([taskId]);
    this.dispatch(removeTransferTask(taskId));
  }

  async resumeTransfer(task: TransferTask, file?: File): Promise<void> {
    if (task.status !== 'failed' && task.status !== 'paused') return;
    if (task.type === 'upload') {
      const source = file ?? this.uploadsService.getUploadFile(task.id);
      if (!source) throw new Error('请选择原始文件以重新上传');
      await this.uploadsService.restartUpload(task, source);
    } else {
      await this.downloadsService.resumeDownload(task);
    }
  }
}
