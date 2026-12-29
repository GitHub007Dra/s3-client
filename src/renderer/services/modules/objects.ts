import { overlapsUpload } from '../uploadQueue';
import type { ObjectClient } from '../s3Bridge';
import type { S3Object, FileItem, PresignedUrl } from '../../../shared/types';

// 部分兼容服务忽略 Delimiter，仍需按真实 Key 提取直接子项并去重。
export function toDirectoryItems(objects: S3Object[], prefix: string): FileItem[] {
  const items = new Map<string, FileItem>();
  for (const obj of objects) {
    if (!obj.key.startsWith(prefix) || obj.key === prefix) continue;
    const relative = obj.key.slice(prefix.length);
    const slash = relative.indexOf('/');
    const isFolder = slash !== -1;
    const name = isFolder ? relative.slice(0, slash) : relative;
    const path = isFolder ? prefix + name + '/' : obj.key;
    if (items.has(path)) continue;
    items.set(path, {
      name,
      path,
      isFolder,
      size: isFolder ? 0 : obj.size,
      lastModified: isFolder ? undefined : obj.lastModified,
    });
  }
  return [...items.values()].sort((a, b) =>
    Number(b.isFolder) - Number(a.isFolder) || a.name.localeCompare(b.name)
  );
}

export class ObjectsService {
  private s3ClientManager: ObjectClient;

  constructor(s3ClientManager: ObjectClient) {
    this.s3ClientManager = s3ClientManager;
  }

  // 由当前浏览视图统一更新 Redux，防止较早的请求覆盖新目录。
  async listObjects(connectionId: string, bucket: string, prefix?: string): Promise<S3Object[]> {
    return this.s3ClientManager.listObjects(connectionId, bucket, prefix, '/');
  }

  /**
   * 获取对象头信息
   */
  async headObject(connectionId: string, bucket: string, key: string) {
    return await this.s3ClientManager.headObject(connectionId, bucket, key);
  }

  /**
   * 上传对象
   */
  async putObject(connectionId: string, bucket: string, key: string, data: Uint8Array) {
    return await this.s3ClientManager.putObject(connectionId, bucket, key, data);
  }

  /**
   * 删除对象
   */
  async deleteObject(connectionId: string, bucket: string, key: string): Promise<void> {
    this.assertCanDelete(connectionId, bucket, key);
    await this.s3ClientManager.deleteObject(connectionId, bucket, key);
  }

  private assertCanDelete(connectionId: string, bucket: string, path: string) {
    if (overlapsUpload(connectionId, bucket, path)) {
      throw new Error('该路径还有文件正在上传，请等上传完成后再删除');
    }
  }

  async moveObject(connectionId: string, bucket: string, sourceKey: string, destinationKey: string) {
    if (overlapsUpload(connectionId, bucket, sourceKey) || overlapsUpload(connectionId, bucket, destinationKey)) {
      throw new Error('源路径或目标路径还有文件正在上传，请等上传完成后再移动');
    }
    return this.s3ClientManager.moveObject(connectionId, bucket, sourceKey, destinationKey);
  }

  async deleteFolder(connectionId: string, bucket: string, prefix: string): Promise<void> {
    this.assertCanDelete(connectionId, bucket, prefix);
    await this.s3ClientManager.deleteFolder(connectionId, bucket, prefix);
  }

  async createFolder(connectionId: string, bucket: string, key: string): Promise<void> {
    await this.s3ClientManager.putObject(connectionId, bucket, key, new Uint8Array(0));
  }

  /**
   * 获取预签名URL
   */
  async getPresignedUrl(connectionId: string, bucket: string, key: string, expiresIn: number): Promise<PresignedUrl> {
    const url = await this.s3ClientManager.getPresignedUrl(connectionId, bucket, key, {
      expiresIn,
      method: 'GET',
    });
    
    return {
      url,
      expiresAt: new Date(Date.now() + expiresIn * 1000),
      duration: expiresIn,
      type: 'download',
    };
  }
}
