import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { readChunk } from '../src/main/s3Transfers';
import { S3ClientManager } from '../src/shared/s3-client';

test('下载边界检查在请求前拒绝无效范围和过大的分块', async t => {
  const manager = S3ClientManager.getInstance();
  const get = t.mock.method(manager, 'getObject', async () => { throw new Error('unexpected request'); });
  for (const range of ['bytes=0-', 'bytes=4-3', 'bytes=0-67108863']) {
    await assert.rejects(readChunk(manager, new AbortController().signal, 'a', 'b', 'k', range), /范围无效/);
  }
  assert.equal(get.mock.callCount(), 0);
});

test('主进程按请求大小限制读取并释放被截断或超长的响应流', async t => {
  const manager = S3ClientManager.getInstance();
  let body: Readable;
  t.mock.method(manager, 'getObject', async () => ({ Body: body, $metadata: { httpStatusCode: 206 } }));
  for (const bytes of [2, 4, 3]) {
    body = Readable.from([Buffer.alloc(bytes, 7)]);
    const result = readChunk(manager, new AbortController().signal, 'a', 'b', 'k', 'bytes=1-3');
    if (bytes === 3) assert.deepEqual((await result).bytes, new Uint8Array([7, 7, 7]));
    else await assert.rejects(result, /分块/);
    assert.ok(body.destroyed);
  }
});

test('缺少 Content-Length 时拒绝下载，避免把未知长度当成空文件', async t => {
  const manager = S3ClientManager.getInstance();
  t.mock.method(manager, 'getClient', () => ({ send: async () => ({}) }));
  await assert.rejects(manager.headObject('a', 'b', 'k'), /未提供文件大小/);
});
