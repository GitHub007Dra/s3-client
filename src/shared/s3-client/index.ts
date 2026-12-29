import {
  S3Client, ListBucketsCommand, CreateBucketCommand, DeleteBucketCommand,
  ListObjectsCommand, GetObjectCommand, PutObjectCommand, DeleteObjectCommand,
  DeleteObjectsCommand, CopyObjectCommand, CreateMultipartUploadCommand,
  UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
  HeadObjectCommand, type BucketLocationConstraint, type GetObjectCommandOutput,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { copySource, moveObjects } from './move';
import type { ConnectionConfig, S3Bucket, S3Object } from '../types';
export type { ConnectionConfig, S3Bucket, S3Object, S3ServiceConfig } from '../types';

// URL 序列化可能折叠独立的点路径段。不能将这样的键交给单对象 DELETE。
function assertDeleteKey(key: string) {
  if (!key || key.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('无法安全删除空对象键或包含独立 . 或 .. 路径段的对象');
  }
}

function deleteBatch(client: S3Client, bucket: string, keys: string[]) {
  const command = new DeleteObjectsCommand({
    Bucket: bucket,
    Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true },
  });
  // OSS 等服务仍要求 Content-MD5。SDK 默认的 CRC32 无法替代它。
  // 在 XML 序列化之后、签名之前对实际发送的字节计算，保留 SDK 原有校验头。
  command.middlewareStack.add(next => async args => {
    const { headers, body } = args.request as { headers: Record<string, string>; body: unknown };
    if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
      throw new Error('无法校验批量删除请求，已停止删除');
    }
    const checksum = new client.config.md5();
    checksum.update(body);
    headers['content-md5'] = client.config.base64Encoder(await checksum.digest());
    return next(args);
  }, { step: 'build', priority: 'low', name: 'deleteObjectsContentMd5' });
  return client.send(command);
}

export class S3ClientManager {
  private clients: Map<string, S3Client> = new Map();
  private configs: Map<string, ConnectionConfig> = new Map();
  
  // 单例模式
  private static instance: S3ClientManager | null = null;

  private constructor() {}

  static getInstance(): S3ClientManager {
    if (!S3ClientManager.instance) {
      S3ClientManager.instance = new S3ClientManager();
    }
    return S3ClientManager.instance;
  }

  async connect(config: ConnectionConfig): Promise<void> {
    const url = new URL(config.endpoint.includes('://') ? config.endpoint : 'https://' + config.endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('请填写有效的 HTTP 或 HTTPS Endpoint，不要包含凭证、查询参数或片段');
    }
    const isAliyunOSS = url.hostname.endsWith('.aliyuncs.com');
    const endpoint = url.href;

    // 同一连接更新凭证时复用 HTTP 池，以免中断旧客户端仍在执行的请求。
    const previous = this.clients.get(config.id);
    const client = new S3Client({
      requestHandler: previous?.config.requestHandler,
      endpoint,
      region: config.region || 'us-east-1',
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        sessionToken: config.sessionToken,
      },
      forcePathStyle: !isAliyunOSS,
    });
    this.clients.set(config.id, client);
    this.configs.set(config.id, config);
  }

  disconnect(connectionId: string): void {
    this.clients.get(connectionId)?.destroy();
    this.clients.delete(connectionId);
    this.configs.delete(connectionId);
  }

  getClient(connectionId: string): S3Client | undefined {
    return this.clients.get(connectionId);
  }

  getConfig(connectionId: string): ConnectionConfig | undefined {
    return this.configs.get(connectionId);
  }

  async testConnection(connectionId: string): Promise<boolean> {
    const client = this.getClient(connectionId);
    if (!client) return false;

    try {
      const command = new ListBucketsCommand({});
      await client.send(command);
      return true;
    } catch {
      return false;
    }
  }

  async listBuckets(connectionId: string): Promise<S3Bucket[]> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await client.send(new ListBucketsCommand({}), {
        abortSignal: controller.signal,
      });
      return (response.Buckets || []).map(bucket => ({
        name: bucket.Name || '',
        creationDate: bucket.CreationDate || new Date(),
        region: this.getConfig(connectionId)?.region || '',
      }));
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error('请求超时，请检查网络连接和Endpoint配置');
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async createBucket(connectionId: string, name: string, region?: string): Promise<S3Bucket> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new CreateBucketCommand({
      Bucket: name,
      CreateBucketConfiguration: region ? {
        LocationConstraint: region as BucketLocationConstraint
      } : undefined
    });

    await client.send(command);
    
    return {
      name,
      creationDate: new Date(),
      region: region || this.getConfig(connectionId)?.region || '',
    };
  }

  async deleteBucket(connectionId: string, name: string): Promise<void> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new DeleteBucketCommand({
      Bucket: name
    });

    await client.send(command);
  }

  // 保留 ListObjects v1，兼容仅实现 Marker 分页的存储服务。
  private async *objectPages(client: S3Client, bucket: string, prefix: string, delimiter?: '/') {
    let marker: string | undefined;
    const markers = new Set<string>();
    while (true) {
      const page = await client.send(new ListObjectsCommand({
        Bucket: bucket,
        Prefix: prefix,
        Delimiter: delimiter,
        Marker: marker,
      }));
      for (const { Key } of page.Contents ?? []) {
        if (!Key || !Key.startsWith(prefix)) {
          throw new Error('存储服务返回了范围外的对象，已停止操作');
        }
      }
      if (!delimiter && page.CommonPrefixes?.length) {
        throw new Error('存储服务未返回目录下的完整对象列表');
      }
      yield page;
      if (!page.IsTruncated) return;

      // 未指定 Delimiter 时 AWS 不提供 NextMarker，续页要用最后一个对象的 Key。
      marker = page.NextMarker || page.Contents?.at(-1)?.Key || page.CommonPrefixes?.at(-1)?.Prefix;
      if (!marker || markers.has(marker)) {
        throw new Error('对象分页标记缺失或重复，无法获取完整列表');
      }
      markers.add(marker);
    }
  }

  async listObjects(connectionId: string, bucket: string, prefix = '', delimiter?: '/'): Promise<S3Object[]> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const objects = new Map<string, S3Object>();
    for await (const page of this.objectPages(client, bucket, prefix, delimiter)) {
      for (const obj of page.Contents ?? []) {
        if (!obj.Key) continue;
        objects.set(obj.Key, {
          key: obj.Key,
          size: obj.Size ?? 0,
          etag: obj.ETag ?? '',
          lastModified: obj.LastModified ?? new Date(),
          storageClass: obj.StorageClass ?? '',
          owner: obj.Owner ? {
            displayName: obj.Owner.DisplayName ?? '',
            id: obj.Owner.ID ?? '',
          } : undefined,
        });
      }
      for (const { Prefix: key } of page.CommonPrefixes ?? []) {
        if (!key || !key.startsWith(prefix) || !key.endsWith('/')) {
          throw new Error('存储服务返回了无效的目录前缀');
        }
        if (!objects.has(key)) {
          objects.set(key, { key, size: 0, etag: '', lastModified: new Date(0), storageClass: '' });
        }
      }
    }
    return [...objects.values()];
  }

  async deleteFolder(connectionId: string, bucket: string, prefix: string): Promise<void> {
    if (!prefix || !prefix.endsWith('/')) throw new Error('删除目录需要明确的目录前缀');
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    // 完整列举成功再删除，避免翻页失败或遍历期间删除导致漏项。
    const keys = new Set<string>();
    for await (const page of this.objectPages(client, bucket, prefix)) {
      for (const { Key } of page.Contents ?? []) {
        if (Key) keys.add(Key);
      }
    }

    const allKeys = [...keys];
    let batchSupported = true;
    for (let i = 0; i < allKeys.length; i += 1000) {
      const batch = allKeys.slice(i, i + 1000);
      if (batchSupported) {
        try {
          const result = await deleteBatch(client, bucket, batch);
          // DeleteObjects 即使 HTTP 200 也可能仅部分成功。
          const failure = result.Errors?.[0];
          if (failure) {
            throw new Error(`部分对象删除失败，${failure.Key}（${failure.Code || failure.Message}）`);
          }
          continue;
        } catch (error) {
          // 仅在明确不支持批量删除时降级，权限或网络错误交给调用方处理。
          const cause = error as { name?: string; $metadata?: { httpStatusCode?: number } };
          const status = cause?.$metadata?.httpStatusCode;
          if (status !== 501 && status !== 405 &&
              !['NotImplemented', 'MethodNotAllowed', 'UnsupportedOperation'].includes(cause?.name ?? '')) {
            throw error;
          }
          batchSupported = false;
        }
      }
      batch.forEach(assertDeleteKey);
      for (const key of batch) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      }
    }
  }

  async getObject(
    connectionId: string, bucket: string, key: string, range?: string,
    options?: { signal?: AbortSignal; ifMatch?: string },
  ): Promise<GetObjectCommandOutput> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: range,
      IfMatch: options?.ifMatch,
    });

    return client.send(command, { abortSignal: options?.signal });
  }

  async putObject(connectionId: string, bucket: string, key: string, body: PutObjectCommandInput['Body'], metadata?: Record<string, string>): Promise<S3Object> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      Metadata: metadata
    });

    const response = await client.send(command);
    
    return {
      key,
      size: body instanceof Uint8Array ? body.byteLength : body instanceof Blob ? body.size : 0,
      etag: response.ETag || '',
      lastModified: new Date(),
      storageClass: '',
    };
  }

  async deleteObject(connectionId: string, bucket: string, key: string): Promise<void> {
    assertDeleteKey(key);
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new DeleteObjectCommand({
      Bucket: bucket,
      Key: key
    });

    await client.send(command);
  }

  async moveObject(
    connectionId: string, bucket: string, sourceKey: string, destinationKey: string,
  ): Promise<{ moved: number }> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('请先连接存储服务');
    // 绑定本次移动的客户端，避免中途切换连接导致分页或删除操作跨服务执行。
    return moveObjects(client, bucket, sourceKey, destinationKey,
      (prefix, delimiter) => this.objectPages(client, bucket, prefix, delimiter));
  }

  async copyObject(connectionId: string, sourceBucket: string, sourceKey: string, destinationBucket: string, destinationKey: string): Promise<S3Object> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new CopyObjectCommand({
      CopySource: copySource(sourceBucket, sourceKey),
      Bucket: destinationBucket,
      Key: destinationKey
    });

    const response = await client.send(command);
    
    return {
      key: destinationKey,
      size: 0,
      etag: response.CopyObjectResult?.ETag || '',
      lastModified: response.CopyObjectResult?.LastModified || new Date(),
      storageClass: '',
    };
  }

  async initiateMultipartUpload(connectionId: string, bucket: string, key: string, metadata?: Record<string, string>): Promise<string> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new CreateMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      Metadata: metadata
    });

    const response = await client.send(command);
    return response.UploadId || '';
  }

  async uploadPart(connectionId: string, uploadId: string, bucket: string, key: string, partNumber: number, body: PutObjectCommandInput['Body']): Promise<{ ETag: string }> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new UploadPartCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      Body: body
    });

    const response = await client.send(command);
    return { ETag: response.ETag || '' };
  }

  async completeMultipartUpload(connectionId: string, uploadId: string, bucket: string, key: string, parts: { PartNumber: number, ETag: string }[]): Promise<S3Object> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts
      }
    });

    const response = await client.send(command);
    
    return {
      key,
      size: 0,
      etag: response.ETag || '',
      lastModified: new Date(),
      storageClass: '',
    };
  }

  async abortMultipartUpload(connectionId: string, uploadId: string, bucket: string, key: string): Promise<void> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new AbortMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId
    });

    await client.send(command);
  }

  async headObject(connectionId: string, bucket: string, key: string): Promise<{ ContentLength: number; ContentType?: string; LastModified?: Date; ETag?: string; metadata?: Record<string, string> }> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new HeadObjectCommand({
      Bucket: bucket,
      Key: key
    });

    const response = await client.send(command);
    
    if (response.ContentLength === undefined) throw new Error('远端未提供文件大小，已停止下载');
    return {
      ContentLength: response.ContentLength,
      ContentType: response.ContentType,
      LastModified: response.LastModified,
      ETag: response.ETag,
      metadata: response.Metadata,
    };
  }

  async getPresignedUrl(connectionId: string, bucket: string, key: string, options: { expiresIn: number, method: 'GET' | 'PUT', fileName?: string }): Promise<string> {
    const client = this.getClient(connectionId);
    if (!client) throw new Error('No client found for connection');

    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      // 添加 ResponseContentDisposition 让浏览器直接下载
      ...(options.fileName && {
        ResponseContentDisposition: `attachment; filename="${options.fileName}"`,
      }),
    });

    return getSignedUrl(client, command, {
      expiresIn: options.expiresIn,
      signableHeaders: new Set(['host']),
    });
  }
}
