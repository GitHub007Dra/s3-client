import type { BucketClient, Chunk, DesktopS3, ObjectClient } from '../../shared/s3Api';
export type { ObjectClient } from '../../shared/s3Api';

export interface DownloadClient extends Pick<ObjectClient, 'headObject'> {
  getObject(connectionId: string, bucket: string, key: string, range: string,
    options?: { signal?: AbortSignal; ifMatch?: string; onProgress?: (loaded: number) => void }
  ): Promise<Omit<Chunk, 'bytes'> & { Body: { transformToByteArray(): Promise<Uint8Array> } }>;
}

export interface UploadClient {
  upload(connectionId: string, bucket: string, key: string, file: File,
    signal: AbortSignal, onProgress: (loaded: number) => void): Promise<{ ETag?: string }>;
}

function api(): DesktopS3 {
  if (!window.desktopS3) throw new Error('请在 S3client 桌面应用中使用存储服务');
  return window.desktopS3;
}

// AbortSignal and SDK streams cannot be cloned across Electron's process boundary.
async function cancellable<T>(signal: AbortSignal | undefined, send: (id: string) => Promise<T>) {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const abort = () => { void api().abort(id).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const result = await send(id);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export const s3: BucketClient & ObjectClient & DownloadClient & UploadClient = {
  connect: config => api().connect(config),
  disconnect: id => api().disconnect(id),
  listBuckets: id => api().listBuckets(id),
  listObjects: (...args) => api().listObjects(...args),
  moveObject: (...args) => api().moveObject(...args),
  headObject: (...args) => api().headObject(...args),
  putObject: (...args) => api().putObject(...args),
  deleteObject: (...args) => api().deleteObject(...args),
  deleteFolder: (...args) => api().deleteFolder(...args),
  getPresignedUrl: (...args) => api().getPresignedUrl(...args),
  async getObject(connectionId, bucket, key, range, options) {
    const { bytes, ...meta } = await cancellable(options?.signal, id =>
      api().readChunk(id, connectionId, bucket, key, range, options?.ifMatch, options?.onProgress));
    return { ...meta, Body: { transformToByteArray: async () => bytes } };
  },
  upload: (connectionId, bucket, key, file, signal, onProgress) =>
    cancellable(signal, id => api().upload(id, connectionId, bucket, key, file, onProgress)),
};
