import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand, ListObjectsCommand,
  type HeadObjectCommandOutput, type S3Client,
} from '@aws-sdk/client-s3';
import { S3ClientManager } from '../src/shared/s3-client';

type Command = ListObjectsCommand | HeadObjectCommand | CopyObjectCommand | DeleteObjectCommand;
type RecordInfo = { size: number; etag: string };

function fixture(t: TestContext, keys: string[]) {
  const records = new Map<string, RecordInfo>(keys.map((key, i) =>
    [key, { size: key.endsWith('/') ? 0 : i + 1, etag: '"source-' + i + '"' }]));
  const history: Command[] = [];
  const metadata = new Map<string, Partial<HeadObjectCommandOutput>>();
  const stub = {
    before: undefined as ((command: Command) => void) | undefined,
    async send(command: Command) {
      assert.equal(command.input.Bucket, 'bucket');
      history.push(command);
      stub.before?.(command);
      if (command instanceof ListObjectsCommand) {
        const { Prefix = '', Marker = '', Delimiter } = command.input;
        const matches = [...records.keys()].sort().filter(key => key.startsWith(Prefix) && key > Marker);
        const page = matches.slice(0, 1000);
        const CommonPrefixes: { Prefix: string }[] = [];
        const Contents = page.flatMap(Key => {
          const slash = Key.indexOf('/', Prefix.length);
          if (Delimiter && slash >= 0) {
            CommonPrefixes.push({ Prefix: Key.slice(0, slash + 1) });
            return [];
          }
          const record = records.get(Key)!;
          return [{ Key, Size: record.size, ETag: record.etag }];
        });
        return { Contents, CommonPrefixes, IsTruncated: matches.length > page.length };
      }
      const key = command.input.Key!;
      const record = records.get(key);
      if (command instanceof CopyObjectCommand) {
        const { CopySource, CopySourceIfMatch, IfNoneMatch } = command.input;
        const source = records.get(decodeURIComponent(CopySource!).slice('bucket/'.length));
        assert.ok(source);
        assert.equal(CopySourceIfMatch, source.etag);
        assert.equal(IfNoneMatch, '*');
        if (record) throw new Error('PreconditionFailed');
        // 副本的 ETag 可以和原件不同。
        const copy = { ...source, etag: '"copy-' + history.length + '"' };
        records.set(key, copy);
        return { CopyObjectResult: { ETag: copy.etag } };
      }
      if (!record) throw new Error('NotFound');
      if (command instanceof HeadObjectCommand) {
        return { ContentLength: record.size, ETag: record.etag, ...metadata.get(key) };
      }
      assert.ok(command instanceof DeleteObjectCommand);
      if (command.input.IfMatch !== record.etag) throw new Error('PreconditionFailed');
      records.delete(key);
      return {};
    },
  };
  const manager = S3ClientManager.getInstance();
  t.mock.method(manager, 'getClient', () => stub as unknown as S3Client);
  const move = (source: string, target: string) => manager.moveObject('id', 'bucket', source, target);
  return { records, history, stub, move, metadata };
}

test('文件移到根目录，保留原始键名并按段编码 CopySource', async t => {
  const name = "照片 1+#%?()!'.txt";
  const source = 'album/' + name;
  const { records, history, move } = fixture(t, [source, name + '.bak']);
  assert.deepEqual(await move(source, name), { moved: 1 });
  const command = history.find(c => c instanceof CopyObjectCommand);
  assert.equal(command?.input.CopySource, 'bucket/album/%E7%85%A7%E7%89%87%201%2B%23%25%3F%28%29%21%27.txt');
  assert.deepEqual([...records.keys()], [name + '.bak', name]);
});

test('无目录标记的文件夹跨 1000 项分页移动，保留空目录和相邻前缀', async t => {
  const keys = ['a/empty/', ...Array.from({ length: 1000 }, (_, i) => 'a/sub/' + i)];
  const { records, history, move } = fixture(t, [...keys, 'a-other/item']);
  assert.deepEqual(await move('a/', 'in/a/'), { moved: 1001 });
  assert.deepEqual(new Set(records.keys()), new Set([...keys.map(key => 'in/' + key), 'a-other/item']));
  const firstDelete = history.findIndex(c => c instanceof DeleteObjectCommand);
  assert.equal(history.slice(0, firstDelete).filter(c => c instanceof HeadObjectCommand && c.input.Key?.startsWith('in/')).length, keys.length + 1);
  for (let i = firstDelete; i < history.length; i += 2) {
    const head = history[i - 1], deletion = history[i];
    assert.ok(head instanceof HeadObjectCommand && deletion instanceof DeleteObjectCommand);
    assert.equal(head.input.Key, 'in/' + deletion.input.Key);
    assert.ok(head.input.IfMatch);
  }
});

test('空目录标记本身可移动', async t => {
  const { records, move } = fixture(t, ['a/']);
  assert.deepEqual(await move('a/', 'b/a/'), { moved: 1 });
  assert.equal(records.get('b/a/')?.size, 0);
  assert.equal(records.has('a/'), false);
});

test('拒绝根目录、原路径、移动到自身子树和不匹配的对象类型', async t => {
  const { history, move } = fixture(t, []);
  for (const [source, target] of [['', 'a/'], ['a/', 'a/'], ['a/', 'a/sub/a/'], ['a/', 'b/a']]) {
    await assert.rejects(move(source, target));
  }
  assert.deepEqual(history, []);
});

test('已存在同名文件或隐式目录时均不覆盖，禁止合并文件夹', async t => {
  const { history, move } = fixture(t, ['a', 'dir/a', 'x/a/child', 'y/a/item']);
  await assert.rejects(move('a', 'dir/a'), /同名/);
  await assert.rejects(move('a', 'x/a'), /同名/);
  await assert.rejects(move('x/a/', 'dir/a/'), /同名/);
  await assert.rejects(move('x/a/', 'y/a/'), /同名/);
  assert.ok(history.every(c => c instanceof ListObjectsCommand));
});

test('不存在的源、超长后代目标键及缺少 ETag 的对象在复制前拒绝', async t => {
  const { records, history, move } = fixture(t, ['a/file', 'a/big', 'long/' + 'x'.repeat(1019)]);
  records.get('a/big')!.etag = '';
  await assert.rejects(move('unknown/', 'dest/unknown/'), /找不到/);
  await assert.rejects(move('a/', 'dest/a/'), /ETag/);
  await assert.rejects(move('long/', 'dest/long/'), /1024/);
  assert.ok(!history.some(c => c instanceof CopyObjectCommand || c instanceof DeleteObjectCommand));
});

test('复制中目标被抢占时不覆盖，也不删除任何源对象', async t => {
  const { records, history, stub, move } = fixture(t, ['a/1', 'a/2']);
  stub.before = command => {
    if (command instanceof CopyObjectCommand && command.input.Key === 'dest/a/2') {
      records.set('dest/a/2', { size: 25, etag: '"other"' });
    }
  };
  await assert.rejects(move('a/', 'dest/a/'), /未删除源对象.*\nPreconditionFailed/);
  assert.equal(records.get('dest/a/2')?.size, 25);
  assert.ok(!history.some(c => c instanceof DeleteObjectCommand));
});

test('校验发现副本截断时保留全部源对象', async t => {
  const { records, history, stub, move } = fixture(t, ['a/1', 'a/2']);
  stub.before = command => {
    if (command instanceof HeadObjectCommand && command.input.Key === 'dest/a/2') {
      records.get('dest/a/2')!.size = 0;
    }
  };
  await assert.rejects(move('a/', 'dest/a/'), /校验失败/);
  assert.ok(!history.some(c => c instanceof DeleteObjectCommand));
});

test('复制期间加入新对象时不删除源目录', async t => {
  const { records, history, stub, move } = fixture(t, ['a/1']);
  stub.before = command => {
    if (command instanceof CopyObjectCommand) records.set('a/2', { size: 1, etag: '"new"' });
  };
  await assert.rejects(move('a/', 'dest/a/'), /源内容发生变化/);
  assert.ok(!history.some(c => c instanceof DeleteObjectCommand));
});

test('删除时源 ETag 已变化则停止，不降级为无条件删除，报告清理进度', async t => {
  const { records, stub, move } = fixture(t, ['a/1', 'a/2', 'a/3']);
  stub.before = command => {
    if (command instanceof DeleteObjectCommand && command.input.Key === 'a/2') {
      records.set('a/2', { size: 7, etag: '"new"' });
    }
  };
  await assert.rejects(move('a/', 'dest/a/'), /删除源对象失败.*1\/3/);
  assert.ok(records.has('a/3') && records.has('dest/a/3'));
  assert.equal(records.get('a/2')?.size, 7);
});

test('全部复制完成后，删除前再次核对目标被替换的情况', async t => {
  const { records, history, stub, move } = fixture(t, ['a/1', 'a/2']);
  let checks = 0;
  stub.before = command => {
    if (command instanceof HeadObjectCommand && command.input.Key === 'dest/a/1' && ++checks === 2) {
      records.get('dest/a/1')!.etag = '"other"';
    }
  };
  await assert.rejects(move('a/', 'dest/a/'), /删除源对象失败.*0\/2/);
  assert.ok(!history.some(c => c instanceof DeleteObjectCommand));
});

test('移动普通文件时复用源 HEAD，保留存储类型、网站跳转和指定的 KMS 密钥', async t => {
  const { history, move, metadata } = fixture(t, ['index.html']);
  metadata.set('index.html', {
    StorageClass: 'STANDARD_IA', WebsiteRedirectLocation: '/home',
    ServerSideEncryption: 'aws:kms', SSEKMSKeyId: 'mock-key', BucketKeyEnabled: true,
  });
  await move('index.html', 'target/index.html');
  const copy = history.find(c => c instanceof CopyObjectCommand);
  assert.ok(copy);
  assert.equal(copy.input.StorageClass, 'STANDARD_IA');
  assert.equal(copy.input.WebsiteRedirectLocation, '/home');
  assert.equal(copy.input.ServerSideEncryption, 'aws:kms');
  assert.equal(copy.input.SSEKMSKeyId, 'mock-key');
  assert.equal(copy.input.BucketKeyEnabled, true);
  assert.equal(history.slice(0, history.indexOf(copy)).filter(c => c instanceof HeadObjectCommand).length, 1);
});

test('目录下的普通加密对象不覆盖桶的默认加密设置，KMS 密钥缺失时中止', async t => {
  const { history, move, metadata } = fixture(t, ['a/file', 'b/file']);
  metadata.set('a/file', { ServerSideEncryption: 'AES256' });
  await move('a/', 'moved/a/');
  const copy = history.find(c => c instanceof CopyObjectCommand);
  assert.ok(copy);
  assert.equal(copy.input.ServerSideEncryption, undefined);
  metadata.set('b/file', { ServerSideEncryption: 'aws:kms:dsse' });
  await assert.rejects(move('b/', 'moved/b/'), /KMS/);
  assert.equal(history.filter(c => c instanceof DeleteObjectCommand).length, 1);
});
