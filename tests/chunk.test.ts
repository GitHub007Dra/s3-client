import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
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

test('下载时上报当前范围内的累计字节数，取消后停止上报并释放响应流', async t => {
  const manager = S3ClientManager.getInstance();
  let body: Readable;
  t.mock.method(manager, 'getObject', async () => ({ Body: body, $metadata: { httpStatusCode: 206 } }));
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const samples: number[] = [];
    body = Readable.from([Buffer.alloc(2), Buffer.alloc(4)]);
    const result = readChunk(manager, controller.signal, 'a', 'b', 'k', 'bytes=10-15', undefined, loaded => {
      samples.push(loaded);
      if (cancel) controller.abort();
    });
    if (cancel) await assert.rejects(result, { name: 'AbortError' });
    else assert.equal((await result).bytes.length, 6);
    assert.deepEqual(samples, cancel ? [2] : [2, 6]);
    assert.ok(body.destroyed);
  }
});

test('下载停顿时补报累计进度，完成、失败或取消后不再补报', async t => {
  const manager = S3ClientManager.getInstance();
  let body: Readable;
  t.mock.method(manager, 'getObject', async () => ({ Body: body, $metadata: { httpStatusCode: 206 } }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);

  for (const outcome of ['stall', 'complete', 'failure', 'cancel']) {
    const controller = new AbortController();
    const samples: number[] = [];
    body = new Readable({ objectMode: true, read() {} });
    const result = readChunk(manager, controller.signal, 'a', 'b', 'k', 'bytes=0-9', undefined,
      loaded => samples.push(loaded));
    body.push(Buffer.alloc(2));
    body.push(Buffer.alloc(3));
    body.push(Buffer.alloc(1));
    await setImmediate();
    assert.deepEqual(samples, [2]);

    if (outcome === 'cancel') {
      controller.abort();
      t.mock.timers.tick(100);
      body.push(Buffer.alloc(4));
      await assert.rejects(result, { name: 'AbortError' });
    } else if (outcome === 'failure') {
      body.push(null);
      await assert.rejects(result, /不完整/);
    } else {
      if (outcome === 'stall') {
        t.mock.timers.tick(100);
        assert.deepEqual(samples, [2, 6]);
      }
      body.push(Buffer.alloc(4));
      body.push(null);
      await result;
    }
    t.mock.timers.tick(200);
    assert.deepEqual(samples, outcome === 'stall' ? [2, 6, 10] : outcome === 'complete' ? [2, 10] : [2]);
    assert.ok(body.destroyed);
  }
});

test('缺少 Content-Length 时拒绝下载，避免把未知长度当成空文件', async t => {
  const manager = S3ClientManager.getInstance();
  t.mock.method(manager, 'getClient', () => ({ send: async () => ({}) }));
  await assert.rejects(manager.headObject('a', 'b', 'k'), /未提供文件大小/);
});
