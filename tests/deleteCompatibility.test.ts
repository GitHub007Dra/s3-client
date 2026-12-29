import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { S3ClientManager } from '../src/shared/s3-client';

test('兼容要求 Content-MD5 的对象存储，按实际批量删除 XML 字节计算摘要并签名', async t => {
  const prefix = 'agent/agent/';
  const keys = [prefix, prefix + '子目录/', prefix + '子目录/中文 #+%2F &amp; &lt;测试&gt;.txt'];
  const methods: string[] = [];
  let body = '';
  let signedHeaders: string[] = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    methods.push(request.method!);
    response.setHeader('Content-Type', 'application/xml');
    if (request.method === 'GET' && url.searchParams.get('prefix') === prefix) {
      const contents = keys.map(key => '<Contents><Key>' + key + '</Key></Contents>').join('');
      response.end('<ListBucketResult><IsTruncated>false</IsTruncated>' + contents + '</ListBucketResult>');
    } else if (request.method === 'POST' && url.searchParams.has('delete')) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const xml = Buffer.concat(chunks);
      body = xml.toString('utf8');
      signedHeaders = request.headers.authorization?.match(/SignedHeaders=([^,]+)/)?.[1].split(';') ?? [];
      const digest = request.headers['content-md5'];
      if (!digest) {
        response.writeHead(400);
        response.end('<Error><Code>MissingArgument</Code><Message>Missing Some Required Arguments.</Message></Error>');
      } else if (digest !== createHash('md5').update(xml).digest('base64')) {
        response.writeHead(400);
        response.end('<Error><Code>BadDigest</Code><Message>Content-MD5 mismatch</Message></Error>');
      } else {
        response.end('<DeleteResult/>');
      }
    } else {
      response.writeHead(400);
      response.end('<Error><Code>InvalidRequest</Code></Error>');
    }
  });

  const manager = S3ClientManager.getInstance();
  const id = 'delete-compatibility-test';
  t.after(() => {
    manager.disconnect(id);
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await manager.connect({
    id, name: id, endpoint: 'http://127.0.0.1:' + address.port, region: 'us-east-1',
    accessKeyId: 'mock', secretAccessKey: 'mock', createdAt: new Date(), updatedAt: new Date(),
  });
  await manager.deleteFolder(id, 'sample', prefix);
  assert.deepEqual(methods, ['GET', 'POST']);
  assert.ok(signedHeaders.includes('content-md5'));
  assert.deepEqual([...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map(match => match[1]), keys);
});
