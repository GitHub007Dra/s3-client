import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { isUploadingBatch, snapshotDrop, uploadBatch } from '../src/renderer/services/uploadQueue';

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
