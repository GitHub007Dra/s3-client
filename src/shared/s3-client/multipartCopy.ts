import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  GetObjectTaggingCommand, HeadObjectCommand, UploadPartCopyCommand,
  type CompletedPart, type HeadObjectCommandOutput, type S3Client,
} from '@aws-sdk/client-s3';
import { copySettings } from './copySettings';

// UploadPartCopy copies byte ranges within the service. No local staging file,
// and no OS-specific path manipulation of keys or tags.
export async function multipartCopy(
  client: S3Client, bucket: string, source: { key: string; size: number; etag: string; info?: HeadObjectCommandOutput },
  destination: string, encodedSource: string,
): Promise<string> {
  const partSize = Math.max(512 * 1024 ** 2, Math.ceil(source.size / 10_000));
  if (partSize > 5 * 1024 ** 3) throw new Error('源对象超过 S3 分片复制大小限制');
  const src = { Bucket: bucket, Key: source.key };
  const target = { Bucket: bucket, Key: destination };
  const info = source.info ?? await client.send(new HeadObjectCommand({ ...src, IfMatch: source.etag }));
  if (info.ContentLength !== source.size || info.ETag !== source.etag || info.MissingMeta) {
    throw new Error('源对象发生变化或元数据不完整');
  }

  // Multipart uploads do not inherit the source metadata or tags automatically.
  const tags = new URLSearchParams();
  if (info.TagCount !== 0) {
    const { TagSet } = await client.send(new GetObjectTaggingCommand(src));
    if (!TagSet || (info.TagCount !== undefined && TagSet.length !== info.TagCount)) {
      throw new Error('无法确认源对象标签');
    }
    for (const { Key, Value } of TagSet) {
      if (!Key || Value === undefined) throw new Error('源对象标签无效');
      tags.append(Key, Value);
    }
  }
  const { UploadId } = await client.send(new CreateMultipartUploadCommand({
    ...target,
    ContentType: info.ContentType,
    ContentLanguage: info.ContentLanguage,
    ContentDisposition: info.ContentDisposition,
    ContentEncoding: info.ContentEncoding,
    CacheControl: info.CacheControl,
    Expires: info.Expires,
    Metadata: info.Metadata,
    ...copySettings(info),
    Tagging: tags.toString().replaceAll('+', '%20') || undefined,
  }));
  if (!UploadId) throw new Error('无法创建分片复制任务');
  const upload = { ...target, UploadId };
  let etag: string | undefined;
  try {
    const parts: CompletedPart[] = [];
    for (let start = 0; start < source.size; start += partSize) {
      const end = Math.min(start + partSize, source.size) - 1;
      const PartNumber = parts.length + 1;
      const { CopyPartResult } = await client.send(new UploadPartCopyCommand({
        ...upload, PartNumber,
        CopySource: encodedSource,
        CopySourceIfMatch: source.etag,
        CopySourceRange: `bytes=${start}-${end}`,
      }));
      if (!CopyPartResult?.ETag) throw new Error(`分片 ${PartNumber} 缺少 ETag`);
      parts.push({ ...CopyPartResult, PartNumber });
    }
    const result = await client.send(new CompleteMultipartUploadCommand({
      ...upload, MultipartUpload: { Parts: parts }, IfNoneMatch: '*',
    }));
    etag = result.ETag;
  } catch (error) {
    try {
      await client.send(new AbortMultipartUploadCommand(upload), { abortSignal: AbortSignal.timeout(15_000) });
    } catch (cleanupError) {
      if (!(cleanupError instanceof Error && cleanupError.name === 'NoSuchUpload')) {
        throw new Error('清理分片失败，请检查存储服务中的未完成上传', { cause: error });
      }
    }
    throw error;
  }
  if (!etag) throw new Error('分片复制结果缺少 ETag');
  return etag;
}
