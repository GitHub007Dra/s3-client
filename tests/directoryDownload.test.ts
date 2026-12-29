import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareDirectoryDownload } from '../src/renderer/services/directoryDownload';

const prefix = 'top/sub/';
const folder = (name: string) => ({ name, path: prefix + name + '/', isFolder: true });
const file = (name: string) => ({ name, path: prefix + name, isFolder: false, size: 4 });
const defaults = {
  prefix, items: [folder('a'), folder('b'), file('test.txt')],
  signal: new AbortController().signal,
  onProgress: () => {},
  ensureDirectory: async () => {},
};

test('混选递归下载以当前目录为基准，保留同名文件、空目录和空文件，重复的对象只下载一次', async () => {
  const calls: string[] = [];
  const dirs: string[] = [];
  const result = await prepareDirectoryDownload({
    ...defaults,
    list: async path => {
      calls.push(path);
      return [
        { key: path + 'test.txt', size: 0 }, { key: path + 'test.txt', size: 0 },
        { key: path + '中文/empty/', size: 0 },
      ];
    },
    ensureDirectory: async path => { dirs.push(path); },
  });
  assert.deepEqual(calls, ['top/sub/a/', 'top/sub/b/']);
  assert.deepEqual(dirs, ['a/中文/empty', 'b/中文/empty']);
  assert.deepEqual(result.files.map(item => [item.relativePath, item.size]),
    [['a/test.txt', 0], ['b/test.txt', 0], ['test.txt', 4]]);
  assert.deepEqual(result.issues, []);
});

test('拒绝不在所选范围的对象，列举失败时继续其他选项并报告原因', async () => {
  const result = await prepareDirectoryDownload({
    ...defaults,
    list: async path => {
      if (path.endsWith('a/')) throw new Error('无权限');
      return [{ key: prefix + 'other/test.txt', size: 1 }];
    },
  });
  assert.deepEqual(result.files.map(item => item.relativePath), ['test.txt']);
  assert.deepEqual(result.issues.map(issue => issue.reason), ['无权限', '存储服务返回了范围外的对象']);
  await assert.rejects(prepareDirectoryDownload({
    ...defaults, items: [file('test'), file('test')], list: async () => [],
  }), /重复/);
});

test('取消扫描后不再列举其他目录或创建本地目录', async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  await assert.rejects(prepareDirectoryDownload({
    ...defaults, signal: controller.signal,
    list: async path => {
      calls.push(path);
      controller.abort();
      return [{ key: path, size: 0 }];
    },
    ensureDirectory: async path => { calls.push(path); },
  }), { name: 'AbortError' });
  assert.deepEqual(calls, [prefix + 'a/']);
});

test('同名文件和隐式目录先保留目录，单个空目录创建失败不会丢失其他文件', async () => {
  const paths: string[] = [];
  const result = await prepareDirectoryDownload({
    ...defaults, items: [file('a'), folder('a')],
    list: async path => [{ key: path + 'empty/', size: 0 }, { key: path + 'f', size: 1 }],
    ensureDirectory: async path => {
      paths.push(path);
      if (path === 'a/empty') throw new Error('无法创建');
    },
  });
  assert.deepEqual(paths, ['a/empty', 'a']);
  assert.equal(result.directories, 1);
  assert.deepEqual(result.issues.map(issue => issue.path), [prefix + 'a/empty/']);
  assert.deepEqual(result.files.map(item => item.relativePath), ['a', 'a/f']);
});
