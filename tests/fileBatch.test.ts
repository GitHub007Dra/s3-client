import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runFileBatch, type BatchProgress } from '../src/renderer/services/fileBatch';
import { uploadBatch } from '../src/renderer/services/uploadQueue';
import { MOVE_CONFLICT } from '../src/shared/move';

const dir = { connectionId: 'demo', bucket: 'bucket', prefix: 'work//' };
const file = { name: 'A %2F.txt', path: 'work//A %2F.txt', isFolder: false };
const folder = { name: 'project', path: 'work//project/', isFolder: true };
const last = { name: 'last', path: 'work//last', isFolder: false };
const unused = async () => assert.fail('不应调用此方法');
const service = { moveObject: unused, deleteObject: unused, deleteFolder: unused };

test('先校验整批路径，禁止部分移动到所选目录或跨目录删除', async () => {
  let called = false;
  const progress = () => { called = true; };
  await assert.rejects(runFileBatch(service, dir, {
    kind: 'move', target: folder.path + 'sub/', items: [file, folder],
  }, progress), /自身或其子目录/);
  for (const bad of [file, { ...file, path: 'other/A %2F.txt' }, { ...folder, path: '' },
    { ...file, name: 'a/b', path: 'work//a/b' }]) {
    await assert.rejects(runFileBatch(service, dir, { kind: 'delete', items: [file, bad] }, progress), /重新选择/);
  }
  assert.equal(called, false);
});

test('批量移动保留完整路径，跳过同名，部分复制失败单独报告，继续处理后续项目', async () => {
  const progress: BatchProgress[] = [];
  const calls: string[][] = [];
  const result = await runFileBatch({
    ...service,
    async moveObject(id, bucket, source, destination) {
      calls.push([id, bucket, source, destination]);
      if (source === file.path) throw new Error("Error invoking remote method 's3:moveObject': Error: " + MOVE_CONFLICT);
      if (source === folder.path) throw new Error('复制或校验失败，可能已有部分副本');
      return { moved: 1 };
    },
  }, dir, { kind: 'move', target: '', items: [file, folder, last] }, step => progress.push(step));
  assert.deepEqual(calls, [
    ['demo', 'bucket', file.path, file.name],
    ['demo', 'bucket', folder.path, 'project/'],
    ['demo', 'bucket', last.path, last.name],
  ]);
  assert.deepEqual(progress.map(p => [p.completed, p.total, p.name]), [[0,3,file.name], [1,3,folder.name], [2,3,last.name]]);
  assert.equal(result.succeeded, 1);
  assert.equal(result.target, '');
  assert.equal(result.movedObjects, 1);
  assert.deepEqual(result.issues, [
    { path: file.path, reason: MOVE_CONFLICT, skipped: true },
    { path: folder.path, reason: '复制或校验失败，可能已有部分副本', skipped: false },
  ]);
});

test('混选删除只递归处理目录，单项失败不会重试或阻塞下一项', async () => {
  const calls: string[][] = [];
  const result = await runFileBatch({
    ...service,
    async deleteObject(...args) { calls.push(['file', ...args]); },
    async deleteFolder(...args) { calls.push(['folder', ...args]); throw new Error('部分对象删除失败'); },
  }, dir, { kind: 'delete', items: [folder, file] }, () => {});
  assert.deepEqual(calls, [
    ['folder', 'demo', 'bucket', folder.path],
    ['file', 'demo', 'bucket', file.path],
  ]);
  assert.equal(result.succeeded, 1);
  assert.deepEqual(result.issues, [{ path: folder.path, reason: '部分对象删除失败', skipped: false }]);
});

test('确认时有上传冲突的项目在排队期间完成上传，仍不移动或删除', async () => {
  for (const kind of ['delete', 'move'] as const) {
    const target = 'out/';
    const upload = uploadBatch({ ...dir, prefix: kind === 'move' ? target : dir.prefix },
      [new File(['new'], file.name)], async () => {});
    const touched: string[] = [];
    const result = await runFileBatch({
      ...service,
      async deleteObject(_id, _bucket, key) { touched.push(key); await upload; },
      async moveObject(_id, _bucket, key) { touched.push(key); await upload; return { moved: 1 }; },
    }, dir, { kind, target, items: [last, file] }, () => {});
    assert.deepEqual(touched, [last.path]);
    assert.equal(result.succeeded, 1);
    assert.equal(result.issues[0].path, file.path);
    assert.match(result.issues[0].reason, /上传/);
  }
});
