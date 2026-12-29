import {
  CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand,
  type HeadObjectCommandOutput, type ListObjectsCommandOutput, type S3Client,
} from '@aws-sdk/client-s3';
import { assertMoveKeys, MOVE_CONFLICT } from '../move';
import { multipartCopy } from './multipartCopy';
import { copySettings } from './copySettings';

type ListPages = (prefix: string, delimiter?: '/') => AsyncIterable<ListObjectsCommandOutput>;
type Source = { key: string; size: number; etag: string; info?: HeadObjectCommandOutput };
const MAX_COPY_SIZE = 5 * 1024 ** 3;

export function copySource(bucket: string, key: string) {
  // CopySource 是请求头，SDK 不会像处理 Key 参数那样替它编码。
  return bucket + '/' + key.split('/').map(segment => encodeURIComponent(segment)
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
}

async function checkDestination(destination: string, pages: ListPages) {
  const name = destination.replace(/\/$/, '');
  const folder = name + '/';
  for await (const page of pages(name, '/')) {
    // 目标可能只有子对象，没有目录标记。一些兼容服务还会忽略 Delimiter。
    if (page.Contents?.some(({ Key }) => Key === name || Key?.startsWith(folder)) ||
        page.CommonPrefixes?.some(({ Prefix }) => Prefix?.startsWith(folder))) {
      throw new Error(MOVE_CONFLICT);
    }
  }
}

async function snapshot(client: S3Client, bucket: string, source: string, pages: ListPages) {
  const result = new Map<string, Source>();
  const add = (key: string, size?: number, etag?: string, info?: HeadObjectCommandOutput) => {
    if (!etag || etag === '*' || size === undefined || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(`无法确认源对象的大小或 ETag，已停止移动（${key}）`);
    }
    if (result.has(key)) throw new Error(`源目录分页返回重复对象（${key}），请刷新后重试`);
    result.set(key, { key, size, etag, info });
  };

  if (source.endsWith('/')) {
    for await (const page of pages(source)) {
      for (const { Key, Size, ETag } of page.Contents ?? []) {
        if (!Key?.startsWith(source)) throw new Error('列表包含源目录外的对象');
        add(Key, Size, ETag);
      }
    }
    if (!result.size) throw new Error('找不到源文件夹，请刷新后重试');
  } else {
    const info = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: source }));
    add(source, info.ContentLength, info.ETag, info);
  }
  return result;
}

async function copy(
  client: S3Client, bucket: string, source: Source, destination: string,
) {
  const encoded = copySource(bucket, source.key);
  if (source.size > MAX_COPY_SIZE) return multipartCopy(client, bucket, source, destination, encoded);
  const info = source.info ?? await client.send(new HeadObjectCommand({
    Bucket: bucket, Key: source.key, IfMatch: source.etag,
  }));
  if (info.ETag !== source.etag || info.ContentLength !== source.size) {
    throw new Error(`源对象发生变化（${source.key}）`);
  }
  const result = await client.send(new CopyObjectCommand({
    ...copySettings(info),
    Bucket: bucket, Key: destination, CopySource: encoded,
    CopySourceIfMatch: source.etag, IfNoneMatch: '*',
  }));
  return result.CopyObjectResult?.ETag;
}

async function verifyCopy(
  client: S3Client, bucket: string, source: Source, destination: string, etag?: string,
) {
  // 分片上传和加密对象的副本 ETag 可能改变，校验的是复制结果和目标 HEAD。
  if (!etag) throw new Error(`复制结果缺少 ETag（${destination}）`);
  const info = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: destination, IfMatch: etag }));
  if (info.ETag !== etag || info.ContentLength !== source.size) {
    throw new Error(`副本的大小或 ETag 与预期不符（${destination}）`);
  }
}

export async function moveObjects(
  client: S3Client, bucket: string, source: string, destination: string, pages: ListPages,
): Promise<{ moved: number }> {
  assertMoveKeys(source, destination);
  await checkDestination(destination, pages);
  const original = await snapshot(client, bucket, source, pages);
  const encoder = new TextEncoder();
  const plans: { item: Source; target: string; etag?: string }[] = Array.from(original.values(), item => {
    const target = destination + item.key.slice(source.length);
    if (encoder.encode(target).length > 1024) throw new Error(`目标对象路径超过 1024 字节（${target}）`);
    if (item.key.split('/').some(part => part === '.' || part === '..')) {
      throw new Error(`目录内含无法安全移动的路径（${item.key}）`);
    }
    return { item, target };
  });

  // 先复制并验证全部对象。即使有一项失败，也等待同组请求结束再通知界面刷新。
  try {
    for (let i = 0; i < plans.length; i += 4) {
      const group = plans.slice(i, i + 4);
      const results = await Promise.allSettled(group.map(async plan => {
        plan.etag = await copy(client, bucket, plan.item, plan.target);
        await verifyCopy(client, bucket, plan.item, plan.target, plan.etag);
      }));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }

    // 捕获复制期间新增、覆盖或删除的对象，避免清理尚未复制的新版本。
    const latest = await snapshot(client, bucket, source, pages);
    if (latest.size !== original.size || plans.some(({ item }) => {
      const current = latest.get(item.key);
      return current?.etag !== item.etag || current.size !== item.size;
    })) throw new Error('移动期间源内容发生变化');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`复制或校验失败，未删除源对象。目标目录可能已有部分副本，请核对后重试。\n${message}`);
  }

  // 不递归删除整个前缀，也不在失败后降级为无条件删除。
  let moved = 0;
  for (const { item, target, etag } of plans) {
    try {
      // 大目录首批副本可能已被其他客户端覆盖。紧邻删除前再核对一次。
      await verifyCopy(client, bucket, item, target, etag);
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: item.key, IfMatch: item.etag }));
      moved++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`删除源对象失败（${item.key}）。已确认删除 ${moved}/${plans.length} 个源对象，请核对两处内容。\n${message}`);
    }
  }
  return { moved };
}
