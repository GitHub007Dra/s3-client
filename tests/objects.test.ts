import assert from 'node:assert/strict';
import { configureStore } from '@reduxjs/toolkit';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import FileBrowser from '../src/components/FileBrowser';
import files, { setFiles } from '../src/renderer/store/slices/filesSlice';
import { test, type TestContext } from 'node:test';
import {
  DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { S3ClientManager } from '../src/shared/s3-client';
import { ObjectsService, toDirectoryItems } from '../src/renderer/services/modules/objects';

type Command = ListObjectsCommand | DeleteObjectCommand | DeleteObjectsCommand | GetObjectCommand;

function mockClient(t: TestContext, send: (command: Command, options?: { abortSignal?: AbortSignal }) => unknown) {
  const client = { send } as unknown as S3Client;
  const manager = S3ClientManager.getInstance();
  t.mock.method(manager, 'getClient', () => client);
  return manager;
}

test('目录浏览使用分隔符并读取目录页和文件页，隐藏自身且合并重复目录', async t => {
  const manager = mockClient(t, command => {
    assert.ok(command instanceof ListObjectsCommand);
    assert.equal(command.input.Delimiter, '/');
    assert.equal(command.input.Prefix, 'test/');
    if (!command.input.Marker) {
      return {
        CommonPrefixes: [{ Prefix: 'test/a/' }],
        IsTruncated: true,
        NextMarker: 'test/a/',
      };
    }
    assert.equal(command.input.Marker, 'test/a/');
    return {
      Contents: [
        { Key: 'test/' },
        { Key: 'test/a/deeper/item' },
        { Key: 'test/b', Size: 50 },
        { Key: 'test/empty/' },
      ],
    };
  });
  const results = await new ObjectsService(manager).listObjects('id', 'bucket', 'test/');
  const items = toDirectoryItems(results, 'test/');
  assert.deepEqual(items.map(item => item.path), ['test/a/', 'test/empty/', 'test/b']);
  assert.equal(items[2].size, 50);
});

test('1001 个对象按最后一个 Key 续页，递归删除按 1000 个一批且不遗漏目录标记', async t => {
  const keys = ['test/', ...Array.from({ length: 1000 }, (_, i) => 'test/sub/' + String(i).padStart(4, '0'))];
  const deleted: string[][] = [];
  const manager = mockClient(t, command => {
    if (command instanceof ListObjectsCommand) {
      assert.equal(command.input.Delimiter, undefined);
      const page = command.input.Marker ? keys.slice(1000) : keys.slice(0, 1000);
      if (command.input.Marker) assert.equal(command.input.Marker, keys[999]);
      return {
        Contents: page.map(Key => ({ Key })),
        IsTruncated: page.length === 1000,
      };
    }
    assert.ok(command instanceof DeleteObjectsCommand);
    const batch = command.input.Delete?.Objects;
    assert.ok(batch);
    deleted.push(batch.map(item => item.Key ?? ''));
    return {};
  });

  const results = await manager.listObjects('id', 'bucket', 'test/');
  assert.deepEqual(results.map(item => item.key), keys);
  await new ObjectsService(manager).deleteFolder('id', 'bucket', 'test/');
  assert.deepEqual(deleted.map(batch => batch.length), [1000, 1]);
  assert.deepEqual(deleted.flat(), keys);
});

test('分页标记循环或缺失时停止，禁止根据不完整列表删除', async t => {
  let sends = 0;
  const manager = mockClient(t, command => {
    sends++;
    assert.ok(command instanceof ListObjectsCommand);
    if (command.input.Prefix === 'missing/') return { IsTruncated: true };
    return { IsTruncated: true, Contents: [{ Key: 'test/file' }] };
  });
  await assert.rejects(manager.deleteFolder('id', 'bucket', 'test/'), /分页标记/);
  await assert.rejects(manager.deleteFolder('id', 'bucket', 'missing/'), /分页标记/);
  assert.equal(sends, 3);
});

test('拒绝删除空前缀、非目录和目录外对象', async t => {
  let sends = 0;
  const manager = mockClient(t, command => {
    sends++;
    assert.ok(command instanceof ListObjectsCommand);
    return { Contents: [{ Key: 'test/ok' }, { Key: 'other/file' }] };
  });
  await assert.rejects(manager.deleteFolder('id', 'bucket', ''), /目录前缀/);
  await assert.rejects(manager.deleteFolder('id', 'bucket', 'test'), /目录前缀/);
  await assert.rejects(manager.deleteFolder('id', 'bucket', 'test/'), /范围外/);
  assert.equal(sends, 1);
});

test('仅在明确不支持批量删除时降级为逐个删除', async t => {
  const deleted: string[] = [];
  const manager = mockClient(t, command => {
    if (command instanceof ListObjectsCommand) {
      return { Contents: [{ Key: 'test/' }, { Key: 'test/child' }] };
    }
    if (command instanceof DeleteObjectsCommand) {
      throw Object.assign(new Error('Unsupported'), { $metadata: { httpStatusCode: 501 } });
    }
    assert.ok(command instanceof DeleteObjectCommand);
    deleted.push(command.input.Key ?? '');
    return {};
  });
  await manager.deleteFolder('id', 'bucket', 'test/');
  assert.deepEqual(deleted, ['test/', 'test/child']);
});

test('批量删除的部分失败和权限错误必须上报，不重试单项', async t => {
  const manager = mockClient(t, command => {
    if (command instanceof ListObjectsCommand) return { Contents: [{ Key: 'test/a' }] };
    assert.ok(command instanceof DeleteObjectsCommand);
    if (command.input.Bucket === 'denied') throw new Error('Denied');
    return { Errors: [{ Key: 'test/a', Code: 'AccessDenied' }] };
  });
  await assert.rejects(manager.deleteFolder('id', 'bucket', 'test/'), /test\/a.*AccessDenied/);
  await assert.rejects(manager.deleteFolder('id', 'denied', 'test/'), /Denied/);
});

test('分块下载传递 IfMatch 与 AbortSignal', async t => {
  const controller = new AbortController();
  const manager = mockClient(t, (command, options) => {
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Range, 'bytes=0-9');
    assert.equal(command.input.IfMatch, '"v1"');
    assert.equal(options?.abortSignal, controller.signal);
    return {};
  });
  await manager.getObject('id', 'bucket', 'file', 'bytes=0-9', {
    ifMatch: '"v1"', signal: controller.signal,
  });
});

test('同一连接更新配置时复用 HTTP 池，明确断开时释放一次', async t => {
  const manager = S3ClientManager.getInstance();
  const config = {
    id: 'lifecycle-test', name: 'test', endpoint: 'https://example.invalid', region: 'us-east-1',
    accessKeyId: 'mock', secretAccessKey: 'mock', createdAt: new Date(), updatedAt: new Date(),
  };
  await manager.connect(config);
  const client = manager.getClient(config.id);
  assert.ok(client);
  const destroy = t.mock.method(client.config.requestHandler as { destroy(): void }, 'destroy');
  await manager.connect({ ...config, region: 'us-east-2' });
  assert.equal(destroy.mock.callCount(), 0);
  assert.equal(manager.getClient(config.id)?.config.requestHandler, client.config.requestHandler);
  manager.disconnect(config.id);
  manager.disconnect(config.id);
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(manager.getClient(config.id), undefined);
  assert.equal(manager.getConfig(config.id), undefined);
});

test('大目录一次只渲染 200 行，并提供所有页码', () => {
  const store = configureStore({ reducer: { files } });
  store.dispatch(setFiles(Array.from({ length: 401 }, (_, i) => ({
    name: `item-${i}`, path: `item-${i}`, isFolder: false,
  }))));
  const browser = createElement(FileBrowser, {
    bucket: { id: 'bucket', name: 'bucket', region: '', creationDate: new Date() },
    connectionId: 'test',
  });
  const html = renderToStaticMarkup(createElement(Provider, { store, children: browser }));
  assert.equal(html.match(/class="file-row/g)?.length, 200);
  assert.equal(html.match(/<option/g)?.length, 3);
  assert.match(html, /item-199/);
  assert.doesNotMatch(html, /item-200/);
});
