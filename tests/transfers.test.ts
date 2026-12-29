import assert from 'node:assert/strict';
import { beforeEach, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { configureStore } from '@reduxjs/toolkit';
import { S3Service } from '../src/renderer/services/modules';
import { DownloadsService } from '../src/renderer/services/modules/downloads';
import { UploadsService } from '../src/renderer/services/modules/uploads';
import { isUploadingBatch, overlapsUpload } from '../src/renderer/services/uploadQueue';
import type { DownloadClient, UploadClient } from '../src/renderer/services/s3Bridge';
import { StorageService } from '../src/renderer/services/storageService';
import type { AppDispatch } from '../src/renderer/store';
import reducer, { addTransferTask } from '../src/renderer/store/slices/transfersSlice';
import type { DownloadBridge } from '../src/shared/localDownloads';

const MiB = 1024 * 1024;
const aborted = { name: 'AbortError' };
const local = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: (key: string) => local.get(key) ?? null,
  setItem: (key: string, value: string) => local.set(key, value),
  removeItem: (key: string) => local.delete(key),
} });
beforeEach(() => {
  local.clear();
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { downloads: { forget: async () => {} } },
  });
});

function setup() {
  const store = configureStore({
    reducer,
    middleware: getDefault => getDefault({ serializableCheck: false }),
  });
  const current = () => Object.values(store.getState().tasks)[0];
  return { store, current, dispatch: store.dispatch as AppDispatch };
}

function mockTransferClock(t: TestContext) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  return (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
}

function downloads(size = MiB + 13) {
  const { dispatch, current, store } = setup();
  const source = new Uint8Array(size).fill(3);
  const ranges: string[] = [];
  let committed: Uint8Array = new Uint8Array([42]);
  let discarded = 0;
  const remote = { etag: 'v1' };
  const hooks = { afterWrite: () => {} };

  const suggested: string[] = [];
  const forgotten: string[] = [];
  const opened: string[] = [];
  const temporary = new Map<string, Uint8Array>();
  const requests: { id: string; token: string; path: string }[] = [];
  const released: string[] = [];
  let resets = 0;
  const bridge: DownloadBridge = {
    async chooseDirectory() { throw new Error('已选择目录，不应再次询问'); },
    async ensureDirectory() {},
    async beginInDirectory(id, token, path) {
      assert.equal(temporary.has(id), false);
      requests.push({ id, token, path });
      temporary.set(id, new Uint8Array(size));
      return path.slice(path.lastIndexOf('/') + 1);
    },
    async releaseDirectory(token) { released.push(token); },
    async begin(id, suggestedName) {
      assert.equal(temporary.has(id), false);
      temporary.set(id, new Uint8Array(size));
      suggested.push(suggestedName);
      return '实际保存的文件.txt';
    },
    async write(id, position, data) {
      const bytes = temporary.get(id);
      assert.ok(bytes);
      bytes.set(data, position);
      hooks.afterWrite();
    },
    async reset(id) {
      const bytes = temporary.get(id);
      assert.ok(bytes);
      bytes.fill(0);
      resets++;
    },
    async abort(id) {
      assert.ok(temporary.delete(id));
      discarded++;
    },
    async commit(id, total) {
      const bytes = temporary.get(id);
      assert.ok(bytes);
      assert.equal(total, size);
      committed = bytes;
      temporary.delete(id);
    },
    async open(id) { opened.push(id); },
    async forget(ids) { forgotten.push(...ids); },
  };
  window.downloads = bridge;

  const client: DownloadClient = {
    headObject: async () => ({ ContentLength: size, ETag: remote.etag }),
    getObject: async (_connection, _bucket, _key, range, options) => {
      assert.ok(range);
      assert.equal(options?.ifMatch, remote.etag);
      assert.equal(options?.signal?.aborted, false);
      ranges.push(range);
      const [start, end] = range.slice(6).split('-').map(Number);
      return {
        ETag: remote.etag, ContentLength: end - start + 1,
        ContentRange: `bytes ${start}-${end}/${size}`, $metadata: { httpStatusCode: 206 },
        Body: { transformToByteArray: async () => source.slice(start, end + 1) },
      };
    },
  };
  const service = new DownloadsService(client, dispatch);
  const panel = new DownloadsService(client, dispatch);
  const start = () => service.downloadFile('connection', 'bucket', 'key', 'name');
  const batch = (paths: string[], token = 'dir') => service.downloadToDirectory('connection', 'bucket', token,
    paths.map(relativePath => ({ key: 'root/' + relativePath, relativePath, size })));
  const pause = async () => {
    hooks.afterWrite = () => panel.pauseDownload(current().id);
    await assert.rejects(start(), aborted);
    hooks.afterWrite = () => {};
  };
  return {
    client, service, panel, start, batch, pause, current, remote, ranges, source, hooks, store, requests, released,
    suggested, forgotten, opened, temporary, resets: () => resets,
    output: () => committed, discarded: () => discarded,
  };
}

test('批量下载一次展示所有任务，多批共享两个名额，可在开始前取消且不访问本地文件', async () => {
  const d = downloads(3);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const head = d.client.headObject;
  const visited: string[] = [];
  d.client.headObject = async (...args) => {
    visited.push(args[2]);
    await gate;
    return head(...args);
  };
  const first = d.batch(['one/a.txt', 'two/a.txt', 'cancel.txt']);
  const second = d.batch(['sub/next.txt', 'top.txt'], 'dir2');
  const tasks = () => Object.values(d.store.getState().tasks);
  await setImmediate();
  assert.deepEqual(tasks().map(t => t.status), ['downloading', 'downloading', 'pending', 'pending', 'pending']);
  assert.deepEqual(d.requests.map(r => r.path), ['one/a.txt', 'two/a.txt']);
  assert.deepEqual(visited, ['root/one/a.txt', 'root/two/a.txt']);
  assert.equal(d.temporary.size, 2);
  assert.equal(tasks()[2].total, 3);
  d.panel.cancelDownload(tasks()[2].id);
  assert.equal(tasks()[2].status, 'cancelled');
  assert.deepEqual(d.released, []);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(tasks().map(t => t.status), ['completed', 'completed', 'cancelled', 'completed', 'completed']);
  assert.deepEqual(d.requests.map(r => r.token), ['dir', 'dir', 'dir2', 'dir2']);
  assert.deepEqual(visited, ['root/one/a.txt', 'root/two/a.txt', 'root/sub/next.txt', 'root/top.txt']);
  assert.deepEqual(d.released.sort(), ['dir', 'dir2']);
  assert.deepEqual(d.suggested, []);
  assert.deepEqual(StorageService.loadTransfers(), []);
});

test('跳过冲突时不发起请求，失败可在原目录重试并保留自动重命名的文件名', async () => {
  const d = downloads(3);
  const begin = window.downloads.beginInDirectory;
  window.downloads.beginInDirectory = async (id, token, path) => {
    if (path === 'skip.txt') return null;
    const name = await begin(id, token, path);
    return name === 'a.txt' ? 'a (1).txt' : name;
  };
  const head = d.client.headObject;
  d.client.headObject = async (...args) => {
    if (args[2] === 'root/sub/a.txt') throw new Error('临时失败');
    return head(...args);
  };
  await d.batch(['skip.txt', 'sub/a.txt', 'done.txt'], 'directory-capability');
  const tasks = Object.values(d.store.getState().tasks);
  assert.deepEqual(tasks.map(t => t.status), ['skipped', 'failed', 'completed']);
  assert.equal(d.requests.length, 2);
  assert.equal(d.ranges.length, 1);
  assert.equal(d.discarded(), 1);
  assert.equal(StorageService.loadTransfers().length, 1);
  assert.equal(JSON.stringify(StorageService.loadTransfers()).includes('directory-capability'), false);
  assert.deepEqual(d.released, []);
  d.client.headObject = head;
  const result = await d.panel.resumeDownload(tasks[1]);
  assert.equal(result.status, 'completed');
  assert.equal(result.fileName, 'a (1).txt');
  assert.equal(result.relativePath, 'sub/a (1).txt');
  assert.deepEqual(d.requests.at(-1), { id: tasks[1].id, token: 'directory-capability', path: result.relativePath });
  assert.deepEqual(d.released, ['directory-capability']);
  assert.deepEqual(d.suggested, []);
  assert.deepEqual(StorageService.loadTransfers(), []);
});

test('批量下载暂停后再次排队，复用临时文件，队中重复恢复无效', async () => {
  const d = downloads();
  d.hooks.afterWrite = () => d.panel.pauseDownload(d.current().id);
  await d.batch(['folder/file.txt']);
  const paused = d.current();
  assert.equal(paused.status, 'paused');
  assert.equal(paused.transferred, MiB);
  assert.deepEqual(d.released, []);
  d.hooks.afterWrite = () => {};
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const head = d.client.headObject;
  d.client.headObject = async (...args) => { await gate; return head(...args); };
  const other = d.batch(['b.txt', 'c.txt'], 'dir2');
  const resuming = d.panel.resumeDownload(paused);
  assert.equal(d.current().status, 'pending');
  await assert.rejects(d.service.resumeDownload(paused), /已在进行/);
  release();
  await other;
  const done = await resuming;
  assert.equal(done.resumedFrom, MiB);
  assert.equal(d.requests.filter(r => r.token === 'dir').length, 1);
  assert.deepEqual(d.released.sort(), ['dir', 'dir2']);
  assert.equal(d.temporary.size, 0);
  assert.deepEqual(d.output(), d.source);
});

test('空目录、取消和移除失败记录都释放目录授权，取消中的本地对话框不会变成跳过', async () => {
  const d = downloads(0);
  await d.batch([], 'empty');
  window.downloads.beginInDirectory = async (_id, _token, path) => {
    if (path === 'fail') throw new Error('无法写入');
    return null;
  };
  const batch = d.batch(['cancel', 'fail']);
  d.panel.cancelDownload(d.current().id);
  await batch;
  assert.equal(d.current().status, 'cancelled');
  assert.deepEqual(d.released, ['empty']);
  const panel = new S3Service(d.store.dispatch as AppDispatch);
  const [failed] = d.store.getState().failedTasks;
  panel.removeTransfer(failed);
  assert.deepEqual(d.released, ['empty', 'dir']);
  assert.deepEqual(StorageService.loadTransfers(), []);
});

test('重启后目录授权不再可用，手动恢复时改用另存为，不会误写之前的目录', async () => {
  const d = downloads();
  d.hooks.afterWrite = () => d.panel.pauseDownload(d.current().id);
  await d.batch(['sub/test.txt']);
  const [saved] = StorageService.loadTransfers();
  assert.equal(saved.relativePath, 'sub/test.txt');
  d.panel.cancelDownload(saved.id);
  const next = downloads();
  next.store.dispatch(addTransferTask(saved));
  const done = await next.panel.resumeDownload(saved);
  assert.deepEqual(next.requests, []);
  assert.deepEqual(next.suggested, ['test.txt']);
  assert.equal(done.fileName, '实际保存的文件.txt');
  assert.equal(done.relativePath, undefined);
  assert.equal(done.resumedFrom, 0);
  assert.deepEqual(next.output(), next.source);
});

test('暂停后保持 paused，同一写入流从已写入的位置继续，成功后清除记录', async () => {
  const d = downloads();
  await d.pause();
  const task = d.current();
  assert.equal(task.status, 'paused');
  assert.equal(task.speed, 0);
  assert.equal(task.transferred, MiB);
  assert.deepEqual(d.store.getState().pausedTasks, [task.id]);
  assert.equal(StorageService.loadTransfers()[0].transferred, MiB);
  assert.deepEqual(d.output(), new Uint8Array([42]));
  const done = await d.panel.resumeDownload(task);
  assert.equal(done.status, 'completed');
  assert.equal(done.resumedFrom, MiB);
  assert.equal(done.chunks.length, 2);
  assert.equal(d.ranges[1], `bytes=${MiB}-${MiB + 12}`);
  assert.deepEqual(d.output(), d.source);
  assert.equal(d.temporary.size, 0);
  assert.equal(d.resets(), 0);
  assert.deepEqual(d.suggested, ['name']);
  assert.deepEqual(StorageService.loadTransfers(), []);
});

test('续传按块内接收量测速，暂停时退回已写入位置，再次续传不跳过未写入内容', async t => {
  const advance = mockTransferClock(t);
  const d = downloads(2 * MiB);
  await d.pause();
  const get = d.client.getObject;
  d.client.getObject = async (...args) => {
    const response = await get(...args);
    const progress = args[4]?.onProgress;
    assert.ok(progress);
    progress(MiB / 4);
    progress(MiB / 2);
    advance(499);
    assert.equal(d.current().transferred, MiB);
    advance(1);
    assert.equal(d.current().transferred, 1.5 * MiB);
    assert.equal(d.current().progress, 75);
    assert.equal(d.current().speed, MiB);
    d.panel.pauseDownload(d.current().id);
    progress(MiB);
    return response;
  };
  await assert.rejects(d.panel.resumeDownload(d.current()), aborted);
  const paused = d.current();
  assert.equal(paused.transferred, MiB);
  assert.equal(paused.progress, 50);
  assert.equal(paused.speed, 0);
  assert.equal(StorageService.loadTransfers()[0].transferred, MiB);
  advance(500);
  assert.equal(d.current(), paused);
  d.client.getObject = get;
  const done = await d.panel.resumeDownload(paused);
  assert.equal(d.ranges[2], d.ranges[1]);
  assert.equal(done.progress, 100);
  assert.equal(done.speed, 0);
  assert.deepEqual(d.output(), d.source);
});

test('重启后仅有进度记录，重新选择文件从零下载，不留下空白前缀', async () => {
  const d = downloads();
  await d.pause();
  const [saved] = StorageService.loadTransfers();
  d.panel.cancelDownload(saved.id); // 模拟旧会话释放流
  const next = downloads();
  next.store.dispatch(addTransferTask(saved));
  const done = await next.panel.resumeDownload(saved);
  assert.equal(done.resumedFrom, 0);
  assert.equal(next.ranges[0], `bytes=0-${MiB - 1}`);
  assert.deepEqual(next.output(), next.source);
});

test('暂停期间同大小对象被替换，丢弃旧临时数据并重新下载', async () => {
  const d = downloads();
  await d.pause();
  d.remote.etag = 'v2';
  d.source.fill(7);
  const done = await d.panel.resumeDownload(d.current());
  assert.equal(done.resumedFrom, 0);
  assert.equal(d.discarded(), 0);
  assert.equal(d.resets(), 1);
  assert.deepEqual(d.suggested, ['name']);
  assert.deepEqual(d.output(), d.source);
});

test('本地文件提交期间不能再取消或暂停，等待主进程返回实际结果', async () => {
  const d = downloads(4);
  const panel = new S3Service(d.store.dispatch as AppDispatch);
  const commit = window.downloads.commit;
  window.downloads.commit = async (id, total) => {
    assert.equal(d.current().committing, true);
    panel.pauseTransfer(id);
    panel.cancelTransfer(id);
    assert.equal(d.current().status, 'downloading');
    await commit(id, total);
  };
  await d.batch(['folder/test.txt']);
  assert.equal(d.current().status, 'completed');
  assert.equal(d.current().committing, false);
  assert.deepEqual(d.output(), d.source);
});

test('取消恢复中的最后一块不会提交临时文件或变回暂停', async () => {
  const d = downloads();
  await d.pause();
  d.hooks.afterWrite = () => d.panel.cancelDownload(d.current().id);
  await assert.rejects(d.service.resumeDownload(d.current()), aborted);
  assert.equal(d.current().status, 'cancelled');
  assert.equal(d.discarded(), 1);
  assert.deepEqual(d.output(), new Uint8Array([42]));
  assert.deepEqual(StorageService.loadTransfers(), []);
});

test('拒绝错误范围、截断内容与变化的 ETag，保留正确失败进度', async () => {
  for (const issue of ['range', 'short', 'etag', 'ignored']) {
    const d = downloads();
    const get = d.client.getObject;
    d.client.getObject = async (...args) => {
      const result = await get(...args);
      if (d.ranges.length === 2) {
        if (issue === 'range') result.ContentRange = 'bytes 0-12/99';
        if (issue === 'short') result.Body.transformToByteArray = async () => new Uint8Array(1);
        if (issue === 'etag') result.ETag = 'v2';
        if (issue === 'ignored') result.$metadata.httpStatusCode = 200;
      }
      return result;
    };
    await assert.rejects(d.start(), /范围|长度|变更/);
    assert.equal(d.current().status, 'failed');
    assert.equal(d.current().speed, 0);
    assert.equal(StorageService.loadTransfers()[0].transferred, MiB);
    assert.equal(d.discarded(), 1);
    assert.deepEqual(d.output(), new Uint8Array([42]));
    d.panel.cancelDownload(d.current().id);
  }
});

test('空文件无需发起 Range 请求', async () => {
  const d = downloads(0);
  const done = await d.start();
  assert.equal(done.progress, 100);
  assert.equal(d.output().length, 0);
  assert.equal(d.ranges.length, 0);
});

test('初次关闭保存对话框标为已取消，HEAD 失败可重试', async () => {
  const first = downloads();
  window.downloads.begin = async () => null;
  await assert.rejects(first.start(), aborted);
  assert.equal(first.current().status, 'cancelled');
  assert.equal(first.discarded(), 0);
  assert.deepEqual(StorageService.loadTransfers(), []);

  const d = downloads();
  d.client.headObject = async () => { throw new Error('No client'); };
  await assert.rejects(d.start(), /No client/);
  assert.equal(d.current().status, 'failed');
  assert.equal(StorageService.loadTransfers()[0].error, 'No client');
  assert.equal(d.discarded(), 1);
  assert.equal(d.temporary.size, 0);
  window.downloads.begin = async () => null;
  await assert.rejects(d.panel.resumeDownload(d.current()), aborted);
  assert.equal(d.current().status, 'paused');
  assert.equal(d.discarded(), 1);
});

test('完成下载显示另存的本地文件名，不会自动打开，清除记录不影响文件', async () => {
  const d = downloads(3);
  const done = await d.start();
  assert.equal(done.fileName, '实际保存的文件.txt');
  assert.equal(d.current().fileName, done.fileName);
  assert.deepEqual(d.opened, []);
  const panel = new S3Service(d.store.dispatch as AppDispatch);
  panel.removeTransfer(done.id);
  assert.deepEqual(d.forgotten, [done.id]);
  assert.deepEqual(d.store.getState().tasks, {});
  assert.equal(d.discarded(), 0);
  assert.deepEqual(d.output(), d.source);
});

test('保存位置确认期间取消下载，释放刚创建的临时文件且不读取远端内容', async () => {
  const d = downloads();
  const start = d.start();
  d.panel.cancelDownload(d.current().id);
  await assert.rejects(start, aborted);
  assert.equal(d.current().status, 'cancelled');
  assert.equal(d.discarded(), 1);
  assert.equal(d.temporary.size, 0);
  assert.deepEqual(d.ranges, []);
  assert.deepEqual(d.output(), new Uint8Array([42]));
});

test('提交本地文件失败后丢弃临时数据，保留原文件并允许重试', async () => {
  const d = downloads(7);
  const commit = window.downloads.commit;
  window.downloads.commit = async () => { throw new Error('无法写入目标'); };
  await assert.rejects(d.start(), /无法写入目标/);
  assert.equal(d.current().status, 'failed');
  assert.equal(d.discarded(), 1);
  assert.deepEqual(d.output(), new Uint8Array([42]));
  window.downloads.commit = commit;
  const task = await d.panel.resumeDownload(d.current());
  assert.equal(task.status, 'completed');
  assert.deepEqual(d.suggested, ['name', task.fileName]);
  assert.deepEqual(d.output(), d.source);
});

test('上传每半秒合并进度，停传五秒后速度归零，完成时立即显示全部字节', async t => {
  const advance = mockTransferClock(t);
  const { dispatch, current } = setup();
  const client: UploadClient = {
    async upload(_id, _bucket, _key, _file, _signal, progress) {
      progress(2);
      progress(3);
      progress(1);
      advance(499);
      assert.equal(current().transferred, 0);
      advance(1);
      assert.equal(current().transferred, 3);
      assert.equal(current().progress, 60);
      assert.equal(current().speed, 6);
      advance(5000);
      assert.equal(current().speed, 0);
      progress(4);
      return {};
    },
  };
  const service = new UploadsService(client, dispatch);
  await service.uploadFile(new File(['hello'], 'hello.txt'), 'c', 'b', 'k');
  const done = current();
  assert.equal(done.status, 'completed');
  assert.equal(done.transferred, 5);
  assert.equal(done.progress, 100);
  assert.equal(done.speed, 0);
  advance(500);
  assert.equal(current(), done);
});

test('上传暂停和失败时保留进度和文件引用，重试沿用原任务 ID，完成后释放', async () => {
  const { dispatch, current, store } = setup();
  const file = new File(['hello'], 'hello.txt');
  const client: UploadClient = {
    async upload(_id, _bucket, _key, _file, signal, progress) {
      progress(2);
      panel.pauseUpload(current().id);
      signal.throwIfAborted();
      return {};
    },
  };
  const service = new UploadsService(client, dispatch);
  const panel = new UploadsService(client, dispatch);
  await assert.rejects(service.uploadFile(file, 'connection', 'bucket', 'key'), aborted);
  const task = current();
  assert.equal(task.status, 'paused');
  assert.equal(panel.getUploadFile(task.id), file);
  assert.equal(StorageService.loadTransfers()[0].transferred, 2);
  await assert.rejects(panel.restartUpload(task, new File(['wrong'], 'another')), /不符/);
  client.upload = async (_id, _bucket, _key, _file, _signal, progress) => {
    progress(4);
    throw new Error('Access denied');
  };
  await assert.rejects(panel.restartUpload(task, file), /Access denied/);
  assert.equal(current().status, 'failed');
  assert.equal(StorageService.loadTransfers()[0].transferred, 4);
  const cached = panel.getUploadFile(task.id);
  assert.equal(cached, file);
  client.upload = async () => ({ ETag: 'ok' });
  const done = await panel.restartUpload(current(), cached);
  assert.deepEqual(Object.keys(store.getState().tasks), [task.id]);
  assert.equal(done.status, 'completed');
  assert.equal(done.resumedFrom, 0);
  assert.equal(panel.getUploadFile(task.id), undefined);
  assert.deepEqual(StorageService.loadTransfers(), []);
});

test('传输中心重试上传时保护实际对象及其父目录，结束后释放冲突', async () => {
  const { dispatch, current } = setup();
  const file = new File(['abc'], 'local.txt');
  const client: UploadClient = { upload: async () => { throw new Error('offline'); } };
  const service = new UploadsService(client, dispatch);
  await assert.rejects(service.uploadFile(file, 'c', 'b', 'dir/sub/remote.txt'), /offline/);
  assert.equal(overlapsUpload('c', 'b', 'dir/'), false);

  const panel = new UploadsService(client, dispatch);
  client.upload = async () => {
    assert.equal(isUploadingBatch('c'), true);
    assert.equal(overlapsUpload('c', 'b', 'dir/sub/remote.txt'), true);
    assert.equal(overlapsUpload('c', 'b', 'dir/'), true);
    assert.equal(overlapsUpload('c', 'b', 'dir/sub/'), true);
    assert.equal(overlapsUpload('c', 'b', 'dir/sub-2/'), false);
    assert.equal(overlapsUpload('other', 'b', 'dir/'), false);
    assert.equal(overlapsUpload('c', 'other', 'dir/'), false);
    return {};
  };
  await panel.restartUpload(current(), file);
  assert.equal(isUploadingBatch('c'), false);
  assert.equal(overlapsUpload('c', 'b', 'dir/sub/remote.txt'), false);
});

test('上传被取消时忽略过期进度回调并清除缓存', async () => {
  const { dispatch, current } = setup();
  const client: UploadClient = {
    async upload(_id, _bucket, _key, _file, _signal, progress) {
      service.cancelUpload(current().id);
      progress(2);
      return {};
    },
  };
  const service = new UploadsService(client, dispatch);
  await assert.rejects(service.uploadFile(new File(['ab'], 'file'), 'c', 'b', 'k'), aborted);
  assert.equal(current().status, 'cancelled');
  assert.equal(overlapsUpload('c', 'b', 'k'), false);
  assert.equal(current().transferred, 0);
  assert.equal(service.getUploadFile(current().id), undefined);
  assert.deepEqual(StorageService.loadTransfers(), []);
});

test('传输中心取消暂停任务时释放写入流、移除持久记录', async () => {
  const d = downloads();
  await d.pause();
  const id = d.current().id;
  const panel = new S3Service(d.store.dispatch as AppDispatch);
  panel.cancelTransfer(id);
  assert.equal(d.current().status, 'cancelled');
  assert.equal(d.discarded(), 1);
  assert.equal(d.temporary.size, 0);
  assert.deepEqual(StorageService.loadTransfers(), []);
  panel.removeTransfer(id);
  assert.deepEqual(d.store.getState().tasks, {});
});

test('上传重试从另一服务实例取回文件，移除失败任务不留记录', async () => {
  const { dispatch, current, store } = setup();
  const file = new File(['abc'], 'a.txt');
  const client: UploadClient = { upload: async () => { throw new Error('offline'); } };
  const service = new UploadsService(client, dispatch);
  await assert.rejects(service.uploadFile(file, 'c', 'b', 'k'), /offline/);
  const panel = new S3Service(dispatch);
  const id = current().id;
  assert.equal(panel.getUploadFile(id), file);
  panel.removeTransfer(id);
  assert.deepEqual(store.getState().tasks, {});
  assert.deepEqual(StorageService.loadTransfers(), []);
  assert.equal(service.getUploadFile(id), undefined);
});

test('本地文件已变更后再次重试必须重新选取来源', async () => {
  const { dispatch, current } = setup();
  const client: UploadClient = {
    upload: async () => { throw new Error('文件已更改，请重新选择文件'); },
  };
  const service = new UploadsService(client, dispatch);
  await assert.rejects(service.uploadFile(new File(['abc'], 'a.txt'), 'c', 'b', 'k'), /重新选择/);
  assert.equal(current().status, 'failed');
  assert.equal(service.getUploadFile(current().id), undefined);
  client.upload = async () => ({ ETag: 'ok' });
  const done = await service.restartUpload(current(), new File(['abc'], 'a.txt'));
  assert.equal(done.status, 'completed');
  assert.deepEqual(StorageService.loadTransfers(), []);
});
