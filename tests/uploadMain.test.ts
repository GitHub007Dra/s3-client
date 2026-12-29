import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { uploadFile } from '../src/main/s3Transfers';
import { S3ClientManager } from '../src/shared/s3-client';

const block = 5 * 1024 * 1024;
type Command = PutObjectCommand | CreateMultipartUploadCommand | UploadPartCommand |
  CompleteMultipartUploadCommand | AbortMultipartUploadCommand;

async function setup(t: TestContext, bytes: Buffer, send: (command: Command, options: { abortSignal: AbortSignal }) => unknown) {
  const dir = await mkdtemp(join(tmpdir(), 's3-upload-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const path = join(dir, 'source');
  await writeFile(path, bytes);
  const { mtimeMs } = await stat(path);
  const manager = S3ClientManager.getInstance();
  t.mock.method(manager, 'getClient', () => ({ send }));
  const progress: number[] = [];
  const start = (signal = new AbortController().signal, key = 'object') =>
    uploadFile(manager, signal, 'connection', 'bucket', key, path, bytes.length,
      Math.floor(mtimeMs), loaded => progress.push(loaded));
  return { start, progress };
}

for (const bytes of [Buffer.alloc(0), Buffer.from('hello')]) {
  test(`${bytes.length} 字节文件使用一次 PutObject 并传入任务信号`, async t => {
    const controller = new AbortController();
    let calls = 0;
    const { start, progress } = await setup(t, bytes, (cmd, options) => {
      calls++;
      assert.ok(cmd instanceof PutObjectCommand);
      assert.equal(options.abortSignal, controller.signal);
      assert.equal(cmd.input.ContentLength, bytes.length);
      assert.deepEqual(cmd.input.Body, bytes);
      return { ETag: 'done' };
    });
    assert.deepEqual(await start(controller.signal), { ETag: 'done' });
    assert.equal(calls, 1);
    assert.deepEqual(progress, [bytes.length]);
  });
}

test('取消小文件时中断其底层请求，另一任务仍可完成', async t => {
  const stop = new AbortController();
  let interrupted = false;
  const { start, progress } = await setup(t, Buffer.from('a'), (cmd, { abortSignal }) => {
    assert.ok(cmd instanceof PutObjectCommand);
    if (cmd.input.Key === 'other') {
      assert.equal(abortSignal.aborted, false);
      return { ETag: 'other' };
    }
    stop.abort();
    interrupted = abortSignal.aborted;
    abortSignal.throwIfAborted();
  });
  const cancelled = assert.rejects(start(stop.signal), { name: 'AbortError' });
  assert.deepEqual(await start(undefined, 'other'), { ETag: 'other' });
  await cancelled;
  assert.ok(interrupted);
  assert.deepEqual(progress, [1]);
});

test('分片并发完成后按编号提交，各段字节与进度均正确', async t => {
  const bytes = Buffer.concat([Buffer.alloc(block, 3), Buffer.from('last')]);
  const { start, progress } = await setup(t, bytes, (cmd, { abortSignal }) => {
    assert.equal(abortSignal.aborted, false);
    if (cmd instanceof CreateMultipartUploadCommand) return { UploadId: 'u1' };
    if (cmd instanceof UploadPartCommand) {
      const { PartNumber, UploadId, Body } = cmd.input;
      assert.equal(UploadId, 'u1');
      assert.deepEqual(Body, PartNumber === 1 ? bytes.subarray(0, block) : bytes.subarray(block));
      return { ETag: 'part' + PartNumber };
    }
    assert.ok(cmd instanceof CompleteMultipartUploadCommand);
    assert.equal(cmd.input.UploadId, 'u1');
    const parts = cmd.input.MultipartUpload?.Parts?.map(part => [part.PartNumber, part.ETag]);
    assert.deepEqual(parts, [[1, 'part1'], [2, 'part2']]);
    return { ETag: 'complete' };
  });
  assert.deepEqual(await start(), { ETag: 'complete' });
  assert.equal(progress.length, 2);
  assert.ok(progress[0] < bytes.length);
  assert.equal(progress[1], bytes.length);
});

for (const reason of ['取消', '失败']) {
  test(`分片${reason}后终止同任务的请求，再用独立信号清理分片`, { timeout: 5000 }, async t => {
    const controller = new AbortController();
    const events: string[] = [];
    let running = false;
    const { start, progress } = await setup(t, Buffer.alloc(block + 1), (cmd, { abortSignal }) => {
      if (cmd instanceof CreateMultipartUploadCommand) return { UploadId: 'u1' };
      if (cmd instanceof AbortMultipartUploadCommand) {
        if (cmd.input.UploadId === 'u1' && !abortSignal.aborted) events.push('cleanup');
        return {};
      }
      assert.ok(cmd instanceof UploadPartCommand);
      if (!running) {
        running = true;
        return new Promise((_, reject) => {
          abortSignal.addEventListener('abort', () => {
            events.push('stopped');
            reject(abortSignal.reason);
          }, { once: true });
        });
      }
      if (reason === '取消') controller.abort();
      abortSignal.throwIfAborted();
      throw new Error('part failed');
    });
    await assert.rejects(start(controller.signal), reason === '取消' ? { name: 'AbortError' } : /part failed/);
    assert.deepEqual(events, ['stopped', 'cleanup']);
    assert.deepEqual(progress, []);
  });
}

test('合并失败时清理本次 UploadId 并保留原始错误', async t => {
  const cleaned: string[] = [];
  const { start } = await setup(t, Buffer.alloc(block + 1), cmd => {
    if (cmd instanceof CreateMultipartUploadCommand) return { UploadId: 'failed' };
    if (cmd instanceof UploadPartCommand) return { ETag: 'ok' };
    if (cmd instanceof CompleteMultipartUploadCommand) throw new Error('cannot complete');
    assert.ok(cmd instanceof AbortMultipartUploadCommand);
    cleaned.push(cmd.input.UploadId ?? '');
  });
  await assert.rejects(start(), /cannot complete/);
  assert.deepEqual(cleaned, ['failed']);
});
