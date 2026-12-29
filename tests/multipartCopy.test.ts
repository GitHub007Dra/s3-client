import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectTaggingCommand, HeadObjectCommand, ListObjectsCommand,
  UploadPartCopyCommand, type S3Client,
} from '@aws-sdk/client-s3';
import { S3ClientManager } from '../src/shared/s3-client';

const size = 5 * 1024 ** 3 + 11;
const source = 'a/a #.bin';
const dest = 'b/a #.bin';

function fixture(t: TestContext, failure?: 'tag' | 'part' | 'finish' | 'missing-etag') {
  const history: string[] = [];
  let offset = 0;
  const client = {
    async send(command: object) {
      history.push(command.constructor.name);
      if (command instanceof ListObjectsCommand) return {};
      if (command instanceof HeadObjectCommand) {
        const ETag = command.input.Key === source ? '"v1"' : '"v2"';
        if (command.input.IfMatch) assert.equal(command.input.IfMatch, ETag);
        return {
          ContentLength: size, ETag, ServerSideEncryption: 'aws:kms', SSEKMSKeyId: 'key-id', BucketKeyEnabled: true,
          ContentType: 'application/octet-stream', Metadata: { kind: 'demo' }, TagCount: 1,
        };
      }
      if (command instanceof GetObjectTaggingCommand) {
        if (failure === 'tag') throw new Error('标签无权访问');
        return { TagSet: [{ Key: 'test', Value: 'x y+z' }] };
      }
      if (command instanceof CreateMultipartUploadCommand) {
        assert.equal(command.input.Key, dest);
        assert.equal(command.input.ServerSideEncryption, 'aws:kms');
        assert.equal(command.input.SSEKMSKeyId, 'key-id');
        assert.equal(command.input.BucketKeyEnabled, true);
        assert.equal(command.input.Tagging, 'test=x%20y%2Bz');
        assert.deepEqual(command.input.Metadata, { kind: 'demo' });
        assert.equal(command.input.ContentType, 'application/octet-stream');
        return { UploadId: 'upload' };
      }
      if (command instanceof UploadPartCopyCommand) {
        assert.equal(command.input.CopySourceIfMatch, '"v1"');
        assert.equal(command.input.CopySource, 'bucket/a/a%20%23.bin');
        assert.equal(command.input.Key, dest);
        assert.equal(command.input.UploadId, 'upload');
        const end = Math.min(size, offset + 512 * 1024 ** 2);
        assert.equal(command.input.CopySourceRange, `bytes=${offset}-${end - 1}`);
        offset = end;
        if (failure === 'part' && command.input.PartNumber === 2) throw new Error('分片失败');
        return { CopyPartResult: { ETag: 'p' + command.input.PartNumber } };
      }
      if (command instanceof CompleteMultipartUploadCommand) {
        assert.equal(offset, size);
        assert.equal(command.input.IfNoneMatch, '*');
        assert.deepEqual(command.input.MultipartUpload?.Parts, Array.from({ length: 11 }, (_, i) =>
          ({ ETag: 'p' + (i + 1), PartNumber: i + 1 })));
        if (failure === 'finish') throw new Error('同名冲突');
        if (failure === 'missing-etag') return {};
        return { ETag: '"v2"' };
      }
      if (command instanceof AbortMultipartUploadCommand) {
        assert.equal(command.input.UploadId, 'upload');
        return {};
      }
      assert.ok(command instanceof DeleteObjectCommand);
      assert.equal(command.input.Key, source);
      assert.equal(command.input.IfMatch, '"v1"');
      return {};
    },
  };
  const manager = S3ClientManager.getInstance();
  t.mock.method(manager, 'getClient', () => client as unknown as S3Client);
  return { history, move: () => manager.moveObject('id', 'bucket', source, dest) };
}

test('超过 5 GiB 的文件通过服务端分片复制，完成后校验并删除源文件', async t => {
  const { history, move } = fixture(t);
  assert.deepEqual(await move(), { moved: 1 });
  assert.equal(history.at(-1), 'DeleteObjectCommand');
  assert.equal(history.filter(name => name === 'UploadPartCopyCommand').length, 11);
  assert.ok(!history.includes('AbortMultipartUploadCommand'));
});

for (const failure of ['tag', 'part', 'finish'] as const) {
  test(`大文件移动遇到 ${failure} 错误时保留源文件并清理已创建的分片任务`, async t => {
    const { history, move } = fixture(t, failure);
    await assert.rejects(move(), /未删除源对象/);
    assert.ok(!history.includes('DeleteObjectCommand'));
    assert.equal(history.includes('AbortMultipartUploadCommand'), failure !== 'tag');
    assert.equal(history.includes('CreateMultipartUploadCommand'), failure !== 'tag');
  });
}

test('分片提交成功却没有 ETag 时保留源并报告验证失败', async t => {
  const { history, move } = fixture(t, 'missing-etag');
  await assert.rejects(move(), /分片复制结果缺少 ETag/);
  assert.equal(history.at(-1), 'CompleteMultipartUploadCommand');
});
