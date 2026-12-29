import type { S3ClientManager } from './s3-client';

export type ObjectClient = Pick<S3ClientManager,
  'listObjects' | 'moveObject' | 'headObject' | 'putObject' | 'deleteObject' | 'deleteFolder' | 'getPresignedUrl'>;
export type BucketClient = Pick<S3ClientManager, 'connect' | 'listBuckets'> & {
  disconnect(id: string): Promise<void>;
};

export interface Chunk {
  bytes: Uint8Array;
  ContentRange?: string;
  ContentLength?: number;
  ETag?: string;
  $metadata: { httpStatusCode?: number };
}

export type DesktopS3 = BucketClient & ObjectClient & {
  readChunk(requestId: string, connectionId: string, bucket: string, key: string,
    range: string, ifMatch?: string, progress?: (loaded: number) => void): Promise<Chunk>;
  upload(requestId: string, connectionId: string, bucket: string, key: string,
    file: File, progress: (loaded: number) => void): Promise<{ ETag?: string }>;
  abort(requestId: string): Promise<void>;
};

declare global {
  interface Window {
    desktopS3?: DesktopS3;
  }
}
