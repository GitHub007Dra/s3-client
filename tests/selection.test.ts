import assert from 'node:assert/strict';
import { test } from 'node:test';
import { store } from '../src/renderer/store';
import { setItems } from '../src/renderer/store/slices/connectionsSlice';
import { s3 } from '../src/renderer/services/s3Bridge';
import { BucketsService } from '../src/renderer/services/modules/buckets';
import { selectConnection, removeConnectionItem } from '../src/renderer/services/selection';
import type { S3Bucket } from '../src/shared/types';

function config(id: string) {
  return {
    id, name: id, endpoint: 'https://example.invalid', region: 'us-east-1',
    accessKeyId: 'demo', secretAccessKey: 'demo', createdAt: new Date(), updatedAt: new Date(),
  };
}
const bucket = (name: string) => ({ name, region: 'us-east-1', creationDate: new Date() });

test('延迟的 A 响应无法覆盖 A → B → A 重新选中的桶列表', async t => {
  let respond!: (buckets: S3Bucket[]) => void;
  const pending = new Promise<S3Bucket[]>(resolve => { respond = resolve; });
  t.mock.method(s3, 'connect', async () => {});
  const list = t.mock.method(s3, 'listBuckets', () => pending);
  const first = store.dispatch(selectConnection(config('a')));
  await Promise.resolve();
  assert.equal(list.mock.callCount(), 1);
  await store.dispatch(selectConnection(config('b'), [bucket('b')]));
  await store.dispatch(selectConnection(config('a'), [bucket('new')]));
  respond([bucket('old')]);
  await first;
  assert.deepEqual(store.getState().files.buckets.map(item => item.name), ['new']);
  assert.equal(store.getState().connections.loading, false);
});

test('删除父目录后清理活动连接、文件和对应后台客户端', async t => {
  const connection = config('a');
  const folder = config('folder');
  store.dispatch(setItems([
    { ...folder, type: 'folder', parentId: null },
    { ...connection, type: 'connection', connection, parentId: folder.id },
  ]));
  await store.dispatch(selectConnection(connection, [bucket('a')]));
  const close = t.mock.method(s3, 'disconnect', async () => {});
  store.dispatch(removeConnectionItem(folder.id));
  assert.equal(store.getState().connections.currentConnectionId, null);
  assert.deepEqual(store.getState().files.buckets, []);
  assert.deepEqual(close.mock.calls.map(call => call.arguments[0]), ['a']);
});

test('测试编辑中的配置失败时只释放临时客户端', async t => {
  const connect = t.mock.method(s3, 'connect', async (candidate: ReturnType<typeof config>) => { assert.ok(candidate.id); });
  const close = t.mock.method(s3, 'disconnect', async () => {});
  t.mock.method(s3, 'listBuckets', async () => { throw new Error('offline'); });
  assert.equal(await new BucketsService(s3).testConnection(config('active')), false);
  const id = connect.mock.calls[0].arguments[0].id;
  assert.notEqual(id, 'active');
  assert.deepEqual(close.mock.calls[0].arguments, [id]);
});
