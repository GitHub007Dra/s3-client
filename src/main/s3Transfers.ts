import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  PutObjectCommand,
  UploadPartCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3';
import type { S3ClientManager } from '../shared/s3-client';
import type { Chunk } from '../shared/s3Api';

export async function readChunk(
  manager: S3ClientManager, signal: AbortSignal, connectionId: string, bucket: string,
  key: string, range: string, ifMatch?: string,
): Promise<Chunk> {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  const start = Number(match?.[1]);
  const end = Number(match?.[2]);
  const size = end - start + 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || size <= 0 || size > 16 * 1024 * 1024) {
    throw new Error('下载分块范围无效');
  }

  const { Body, ContentRange, ContentLength, ETag, $metadata } =
    await manager.getObject(connectionId, bucket, key, range, { signal, ifMatch });
  if (!(Body instanceof Readable)) throw new Error('下载响应缺少文件内容');
  // Do not buffer the whole object if an endpoint ignores Range.
  try {
    if (ContentLength !== undefined && ContentLength !== size) throw new Error('下载分块长度不符');
    const bytes = new Uint8Array(size);
    let written = 0;
    for await (const chunk of Body) {
      signal.throwIfAborted();
      if (!(chunk instanceof Uint8Array) || written + chunk.length > size) throw new Error('下载分块超出请求范围');
      bytes.set(chunk, written);
      written += chunk.length;
    }
    if (written !== size) throw new Error('下载分块不完整');
    return { bytes, ContentLength, ContentRange, ETag, $metadata: { httpStatusCode: $metadata.httpStatusCode } };
  } finally {
    Body.destroy();
  }
}

const MIN_PART_SIZE = 5 * 1024 * 1024;
const MAX_PARTS = 10_000;

export async function uploadFile(
  manager: S3ClientManager, signal: AbortSignal, connectionId: string, bucket: string, key: string,
  path: string, size: number, modified: number, onProgress: (loaded: number) => void,
) {
  const client = manager.getClient(connectionId);
  if (!client) throw new Error('请先连接存储服务');
  signal.throwIfAborted();
  const source = await open(path, 'r');
  const target = { Bucket: bucket, Key: key };

  async function checkFile() {
    const stat = await source.stat();
    if (!stat.isFile() || stat.size !== size || !Number.isFinite(modified) ||
      Math.abs(stat.mtimeMs - modified) >= 2) {
      throw new Error('文件已更改，请重新选择文件');
    }
  }

  // 使用显式偏移量，并发读取不会互相移动文件指针。Buffer 也可供 SDK 重试。
  async function readPart(start: number, length: number, abortSignal: AbortSignal) {
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      abortSignal.throwIfAborted();
      const result = await source.read(bytes, offset, length - offset, start + offset);
      if (!result.bytesRead) throw new Error('文件已更改，请重新选择文件');
      offset += result.bytesRead;
    }
    abortSignal.throwIfAborted();
    return bytes;
  }

  try {
    await checkFile();
    signal.throwIfAborted();
    if (size <= MIN_PART_SIZE) {
      const Body = await readPart(0, size, signal);
      await checkFile();
      signal.throwIfAborted();
      const { ETag } = await client.send(
        new PutObjectCommand({ ...target, Body, ContentLength: size }), { abortSignal: signal },
      );
      signal.throwIfAborted();
      onProgress(size);
      return { ETag };
    }

    const partSize = Math.max(MIN_PART_SIZE, Math.ceil(size / MAX_PARTS));
    if (partSize > 5 * 1024 ** 3) throw new Error('文件超出 S3 分片上传大小限制');
    const count = Math.ceil(size / partSize);
    // 常规文件最多并发 4 片。分片增大时减少并发，避免同时缓存多份大块数据。
    const workers = Math.min(count, 4, Math.max(1, Math.floor(4 * MIN_PART_SIZE / partSize)));
    const { UploadId } = await client.send(new CreateMultipartUploadCommand(target), { abortSignal: signal });
    if (!UploadId) throw new Error('创建分片上传失败，存储服务未返回上传 ID');
    const upload = { ...target, UploadId };
    const stop = new AbortController();
    const abortSignal = AbortSignal.any([signal, stop.signal]);
    const parts: CompletedPart[] = [];
    let next = 0;
    let loaded = 0;

    const worker = async () => {
      while (next < count) {
        const index = next++;
        const start = index * partSize;
        const length = Math.min(partSize, size - start);
        const Body = await readPart(start, length, abortSignal);
        abortSignal.throwIfAborted();
        const PartNumber = index + 1;
        const { ETag, ChecksumCRC32 } = await client.send(
          new UploadPartCommand({ ...upload, Body, PartNumber, ContentLength: length }), { abortSignal },
        );
        abortSignal.throwIfAborted();
        if (!ETag) throw new Error(`第 ${PartNumber} 个分片缺少 ETag`);
        parts[index] = { PartNumber, ETag, ChecksumCRC32 };
        loaded += length;
        onProgress(loaded);
      }
    };

    const pending = Array.from({ length: workers }, worker);
    try {
      await Promise.all(pending);
      await checkFile();
      signal.throwIfAborted();
      const { ETag } = await client.send(
        new CompleteMultipartUploadCommand({ ...upload, MultipartUpload: { Parts: parts } }),
        { abortSignal: signal },
      );
      return { ETag };
    } catch (error) {
      // 只中止本任务的并发分片，等待它们退出后再用独立信号清理远端会话。
      stop.abort();
      await Promise.allSettled(pending);
      try {
        await client.send(new AbortMultipartUploadCommand(upload), { abortSignal: AbortSignal.timeout(15_000) });
      } catch {
        console.warn('清理未完成的远端上传分片失败');
      }
      throw error;
    }
  } finally {
    await source.close();
  }
}
