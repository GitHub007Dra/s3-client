import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { configureStore } from '@reduxjs/toolkit';
import { S3Service } from '../src/renderer/services/modules';
import { DownloadsService } from '../src/renderer/services/modules/downloads';
import { UploadsService } from '../src/renderer/services/modules/uploads';
import type { DownloadClient, UploadClient } from '../src/renderer/services/s3Bridge';
import { StorageService } from '../src/renderer/services/storageService';
import type { AppDispatch } from '../src/renderer/store';
import reducer, { addTransferTask } from '../src/renderer/store/slices/transfersSlice';

const MiB = 1024 * 1024;
const aborted = { name: 'AbortError' };
const local = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: (key: string) => local.get(key) ?? null,
  setItem: (key: string, value: string) => local.set(key, value),
  removeItem: (key: string) => local.delete(key),
} });
beforeEach(() => local.clear());

function setup() {
  const store = configureStore({
    reducer,
    middleware: getDefault => getDefault({ serializableCheck: false }),
  });
  const current = () => Object.values(store.getState().tasks)[0];
  return { store, current, dispatch: store.dispatch as AppDispatch };
}

function downloads(size = MiB + 13) {
  const { dispatch, current, store } = setup();
  const source = new Uint8Array(size).fill(3);
  const ranges: string[] = [];
  let committed = new Uint8Array([42]);
  let discarded = 0;
  const remote = { etag: 'v1' };
  const hooks = { afterWrite: () => {} };

  const handle = {
    async createWritable(options?: { keepExistingData?: boolean }) {
      assert.equal(options?.keepExistingData, false);
      const bytes = new Uint8Array(size);
      return {
        async write({ position, data }: { position: number; data: Uint8Array }) {
          bytes.set(data, position);
          hooks.afterWrite();
        },
        async abort() { discarded++; },
        async close() { committed = bytes; },
      };
    },
  } as unknown as FileSystemFileHandle;
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { showSaveFilePicker: async () => handle },
  });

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
  const pause = async () => {
    hooks.afterWrite = () => panel.pauseDownload(current().id);
    await assert.rejects(start(), aborted);
    hooks.afterWrite = () => {};
  };
  return {
    client, service, panel, start, pause, current, remote, ranges, source, hooks, store,
    output: () => committed, discarded: () => discarded,
  };
}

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
  assert.equal(d.panel.getDownloadHandle(task.id), undefined);
  assert.deepEqual(StorageService.loadTransfers(), []);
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
  assert.equal(d.discarded(), 1);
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
  window.showSaveFilePicker = async () => { throw new DOMException('cancel', 'AbortError'); };
  await assert.rejects(first.start(), aborted);
  assert.equal(first.current().status, 'cancelled');
  assert.deepEqual(StorageService.loadTransfers(), []);

  const d = downloads();
  d.client.headObject = async () => { throw new Error('No client'); };
  await assert.rejects(d.start(), /No client/);
  assert.equal(d.current().status, 'failed');
  assert.equal(StorageService.loadTransfers()[0].error, 'No client');
  window.showSaveFilePicker = async () => { throw new DOMException('cancel', 'AbortError'); };
  await assert.rejects(d.panel.resumeDownload(d.current()), aborted);
  assert.equal(d.current().status, 'paused');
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
  assert.equal(d.service.getDownloadHandle(id), undefined);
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
