import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  cancelQueuedUpload, getUploadQueueSnapshot, isUploadingBatch, overlapsUpload,
  snapshotDrop, subscribeUploadQueue, uploadBatch,
} from '../src/renderer/services/uploadQueue';

const destination = { connectionId: 'a', bucket: 'bucket', prefix: 'folder/' };
const file = (name: string, body = name) => new File([body], name);

test('多个批次合计最多两个上传，切换目录后仍使用批次最初的目标', async () => {
  let active = 0;
  let peak = 0;
  const keys: string[] = [];
  const send = async (_file: File, connectionId: string, bucket: string, key: string) => {
    peak = Math.max(peak, ++active);
    keys.push([connectionId, bucket, key].join('/'));
    await setImmediate();
    active--;
  };
  const selected = { ...destination };
  const first = uploadBatch(selected, [file('first')], send);
  selected.prefix = 'other/';
  selected.connectionId = 'b';
  const second = uploadBatch(selected, Array.from({ length: 50 }, (_, i) => file(String(i))), send);
  assert.equal(isUploadingBatch('a'), true);
  assert.equal(isUploadingBatch('b'), true);
  assert.equal(isUploadingBatch('c'), false);
  assert.equal((await first).succeeded, 1);
  assert.equal(isUploadingBatch('a'), false);
  assert.equal(isUploadingBatch('b'), true);
  assert.equal((await second).succeeded, 50);
  assert.equal(isUploadingBatch('b'), false);
  assert.equal(peak, 2);
  assert.equal(keys[0], 'a/bucket/folder/first');
  assert.ok(keys.slice(1).every(key => key.startsWith('b/bucket/other/')));
});

test('重复目标按提交顺序覆盖，独立文件无需等待重复项', async () => {
  const completed: string[] = [];
  const send = async (source: File) => {
    const value = await source.text();
    if (value === 'first') await setImmediate();
    completed.push(value);
  };
  const first = uploadBatch(destination, [
    file('same', 'first'), file('same', 'second'), file('other'),
  ], send);
  const second = uploadBatch(destination, [file('same', 'third')], send);
  const results = await Promise.all([first, second]);
  assert.deepEqual(completed, ['other', 'first', 'second', 'third']);
  assert.deepEqual(results.map(result => result.succeeded), [3, 1]);
  assert.equal(isUploadingBatch('a'), false);
});

test('失败与暂停分别统计，后续同名项可继续执行', async () => {
  let count = 0;
  const result = await uploadBatch(destination, [file('a'), file('a'), file('a')], async () => {
    if (++count === 1) throw new Error('failed');
    if (count === 2) throw new DOMException('stopped', 'AbortError');
  });
  assert.deepEqual(result, { succeeded: 1, failed: 1, stopped: 1, firstError: 'a — failed' });
  assert.equal(isUploadingBatch('a'), false);
});

test('拖放在首个 await 前保存全部入口，逐批读取目录，支持目录选择的相对路径', async () => {
  const entry = (name: string) => ({
    name, isDirectory: false, isFile: true,
    file: (resolve: (file: File) => void) => resolve(file(name)),
  });
  const pages = [[entry('one')], [entry('two')], []];
  const directory = {
    isDirectory: true, name: 'sub',
    createReader: () => ({ readEntries: (next: (items: unknown[]) => void) => next(pages.shift()!) }),
  };
  const input = file('via-input');
  Object.defineProperty(input, 'webkitRelativePath', { value: 'picked/via-input' });
  let available = true;
  const data = {
    items: [directory, entry('root')].map(source => ({
      webkitGetAsEntry: () => available ? source : null,
    })),
  } as unknown as DataTransfer;
  const sources = snapshotDrop(data);
  available = false;
  const uploaded: string[] = [];
  await uploadBatch(destination, [...sources, input], async (_file, _id, _bucket, key) => {
    uploaded.push(key);
  });
  assert.deepEqual(uploaded, ['folder/sub/one', 'folder/sub/two', 'folder/root', 'folder/picked/via-input']);
});

test('等待上传的文件与移动源或目标重叠时检测冲突，其他桶和相邻目录不受影响', async () => {
  const input = file('test.txt');
  Object.defineProperty(input, 'webkitRelativePath', { value: 'sub/test.txt' });
  const batch = uploadBatch(destination, [input], async () => {});
  assert.equal(overlapsUpload('a', 'bucket', 'folder/sub/'), true);
  assert.equal(overlapsUpload('a', 'bucket', 'folder/sub/test.txt'), true);
  assert.equal(overlapsUpload('a', 'bucket', 'folder/sub-1/'), false);
  assert.equal(overlapsUpload('a', 'other', 'folder/sub/'), false);
  await batch;
  assert.equal(overlapsUpload('a', 'bucket', 'folder/sub/'), false);
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { release, promise };
}

function directory(name: string, children: FileSystemEntry[], afterPage?: Promise<void>) {
  return {
    name, isDirectory: true,
    createReader() {
      let read = false;
      return {
        readEntries(next: (items: FileSystemEntry[]) => void) {
          if (!read) next(children);
          else if (afterPage) void afterPage.then(() => next([]));
          else next([]);
          read = true;
        },
      };
    },
  } as unknown as FileSystemDirectoryEntry;
}

test('多目录扫描不受上传速度和预读数量限制，仅按空闲名额读取文件，取消后不读取', async t => {
  const uploads = gate();
  const scan = gate();
  const reads: string[] = [];
  const sent: string[] = [];
  const entries = (prefix: string) => Array.from({ length: 20 }, (_, i) => {
    const name = prefix + i;
    return {
      name, isDirectory: false, isFile: true,
      file(resolve: (source: File) => void) {
        reads.push(name);
        resolve(file(name));
      },
    } as unknown as FileSystemFileEntry;
  });
  let notifications = 0;
  const unsubscribe = subscribeUploadQueue(() => { notifications++; });
  const batch = uploadBatch(destination, [
    directory('first', entries('a')),
    directory('second', [directory('nested', entries('b'))], scan.promise),
  ], async source => {
    sent.push(source.name);
    await uploads.promise;
  });
  t.after(async () => {
    unsubscribe();
    scan.release();
    uploads.release();
    await batch;
  });
  assert.equal(getUploadQueueSnapshot().scanning, true);
  await setImmediate();
  const scanning = getUploadQueueSnapshot();
  assert.equal(scanning, getUploadQueueSnapshot());
  assert.equal(scanning.scanning, true);
  assert.equal(scanning.discovered, 40);
  assert.equal(scanning.waiting.length, 38);
  assert.deepEqual(reads, ['a0', 'a1']);
  assert.deepEqual(sent, reads);
  const last = scanning.waiting[37];
  assert.equal(last.key, 'folder/second/nested/b19');
  assert.equal(last.fileName, 'b19');
  cancelQueuedUpload(last.id);
  cancelQueuedUpload(last.id);
  assert.equal(getUploadQueueSnapshot().waiting.length, 37);
  assert.equal(getUploadQueueSnapshot().discovered, 40);
  scan.release();
  await setImmediate();
  assert.equal(getUploadQueueSnapshot().scanning, false);
  assert.equal(getUploadQueueSnapshot().discovered, 0);
  assert.ok(notifications >= 1 && notifications < 10);
  uploads.release();
  assert.deepEqual(await batch, { succeeded: 39, stopped: 1, failed: 0 });
  assert.equal(reads.includes('b19'), false);
  assert.equal(sent.includes('b19'), false);
  assert.deepEqual(getUploadQueueSnapshot().waiting, []);
});

test('取消另一批次的全部重名等待项立即结束该批次，独立目标可以先上传', async () => {
  const block = gate();
  const sent: string[] = [];
  const send = async (source: File) => {
    const text = await source.text();
    sent.push(text);
    if (text === 'first') await block.promise;
  };
  const first = uploadBatch(destination, [file('same', 'first'), file('same', 'second')], send);
  const cancelled = uploadBatch(destination, [file('same', 'third')], send);
  const later = uploadBatch(destination, [file('same', 'fourth'), file('other')], send);
  await setImmediate();
  const queued = getUploadQueueSnapshot().waiting;
  assert.equal(queued.length, 3);
  assert.equal(new Set(queued.map(item => item.id)).size, 3);
  assert.deepEqual(sent, ['first', 'other']);
  cancelQueuedUpload(queued[1].id);
  assert.deepEqual(await cancelled, { succeeded: 0, stopped: 1, failed: 0 });
  assert.deepEqual(getUploadQueueSnapshot().waiting, [queued[0], queued[2]]);
  block.release();
  await Promise.all([first, later]);
  assert.deepEqual(sent, ['first', 'other', 'second', 'fourth']);
});

test('扫描失败和延迟打开文件失败均计入批次结果，不阻塞后续文件', async () => {
  const badDir = {
    name: 'broken', isDirectory: true,
    createReader() { throw new Error('无法读取目录'); },
  } as unknown as FileSystemDirectoryEntry;
  const badFile = {
    name: 'bad', isDirectory: false, isFile: true,
    file(_resolve: unknown, reject: (error: Error) => void) { reject(new Error('已删除')); },
  } as unknown as FileSystemFileEntry;
  const sent: string[] = [];
  const result = await uploadBatch(destination, [
    badDir, directory('sub', [badFile]), file('ok'),
  ], async source => { sent.push(source.name); });
  assert.deepEqual(sent, ['ok']);
  assert.deepEqual(result, {
    succeeded: 1, failed: 2, stopped: 0, firstError: 'broken — 无法读取目录',
  });
  assert.equal(isUploadingBatch('a'), false);
});

test('打开和检查文件期间仍显示在队列中，取消后不发起上传，也不重复计数', async () => {
  const opening = gate();
  const checking = gate();
  const slowEntry = {
    name: 'opening', isDirectory: false, isFile: true,
    file(resolve: (source: File) => void) {
      void opening.promise.then(() => resolve(file('opening')));
    },
  } as unknown as FileSystemFileEntry;
  const slowFile = file('checking');
  Object.defineProperty(slowFile, 'slice', {
    value: () => ({ arrayBuffer: () => checking.promise }),
  });
  const sent: string[] = [];
  const batch = uploadBatch(destination, [slowEntry, slowFile, file('next')], async source => {
    sent.push(source.name);
  });
  await setImmediate();
  const queued = getUploadQueueSnapshot().waiting;
  assert.deepEqual(queued.map(item => item.fileName), ['opening', 'checking', 'next']);
  cancelQueuedUpload(queued[0].id);
  cancelQueuedUpload(queued[1].id);
  assert.deepEqual(getUploadQueueSnapshot().waiting, [queued[2]]);
  opening.release();
  checking.release();
  assert.deepEqual(await batch, { succeeded: 1, failed: 0, stopped: 2 });
  await setImmediate();
  assert.deepEqual(sent, ['next']);
  assert.deepEqual(getUploadQueueSnapshot().waiting, []);
});
