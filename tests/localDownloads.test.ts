import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LocalDownloads } from '../src/main/localDownloads';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 's3-download-'));
  const downloads = new LocalDownloads();
  t.after(async () => {
    try {
      await downloads.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  return { downloads, dir, path: join(dir, '另存为 #文件.txt'), id: randomUUID() };
}

test('分块下载提交前保留原件，提交后才可按任务打开实际保存路径', async t => {
  const { downloads, dir, path, id } = await setup(t);
  await writeFile(path, 'original');
  await assert.rejects(downloads.resolve(id));
  await downloads.begin(id, path);
  await downloads.write(id, 0, Uint8Array.of(0, 1, 2));
  await downloads.write(id, 3, Uint8Array.of(9, 3, 255, 9).subarray(1, 3));
  assert.equal(await readFile(path, 'utf8'), 'original');
  await assert.rejects(downloads.resolve(id));
  await downloads.commit(id, 5);
  assert.equal(await downloads.resolve(id), path);
  assert.deepEqual(await readFile(path), Buffer.from([0, 1, 2, 3, 255]));
  assert.deepEqual(await readdir(dir), [basename(path)]);
});

test('重置下载后从零写入，较短的新文件没有原分块末尾内容', async t => {
  const { downloads, path, id } = await setup(t);
  await downloads.begin(id, path);
  await downloads.write(id, 0, Buffer.from('old content'));
  await downloads.reset(id);
  await downloads.write(id, 0, Buffer.from('new'));
  await downloads.commit(id, 3);
  assert.equal(await readFile(await downloads.resolve(id), 'utf8'), 'new');
});

test('提交长度不匹配时保留原件，不能打开未完成的下载', async t => {
  const { downloads, path, id } = await setup(t);
  await writeFile(path, 'original');
  await downloads.begin(id, path);
  await downloads.write(id, 0, Buffer.from('short'));
  await assert.rejects(downloads.commit(id, 8));
  await assert.rejects(downloads.resolve(id));
  assert.equal(await readFile(path, 'utf8'), 'original');
});

test('取消下载移除临时文件并释放目标路径，再次保存空文件可正常打开', async t => {
  const { downloads, dir, path, id } = await setup(t);
  await downloads.begin(id, path);
  await downloads.write(id, 0, Buffer.from('unfinished'));
  await downloads.abort(id);
  await assert.rejects(downloads.resolve(id));
  assert.deepEqual(await readdir(dir), []);
  const second = randomUUID();
  await downloads.begin(second, path);
  await downloads.commit(second, 0);
  assert.equal((await readFile(await downloads.resolve(second))).length, 0);
});

test('并发下载到同一路径只有一个任务可写，另一个任务无法打开结果', async t => {
  const { downloads, path } = await setup(t);
  const ids = [randomUUID(), randomUUID()];
  const results = await Promise.allSettled(ids.map(id => downloads.begin(id, path)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const winner = results.findIndex(r => r.status === 'fulfilled');
  await downloads.write(ids[winner], 0, Uint8Array.of(42));
  await downloads.commit(ids[winner], 1);
  assert.equal(await downloads.resolve(ids[winner]), path);
  await assert.rejects(downloads.resolve(ids[1 - winner]));
  assert.deepEqual(await readFile(path), Buffer.from([42]));
});

for (const change of ['移动', '删除', '同名替换', '替换为目录']) {
  test('本地文件被' + change + '后，旧下载记录无法打开该路径', async t => {
    const { downloads, dir, path, id } = await setup(t);
    await downloads.begin(id, path);
    await downloads.write(id, 0, Buffer.from('data'));
    await downloads.commit(id, 4);
    if (change === '删除') {
      await unlink(path);
    } else {
      // 保留原文件，避免删除后文件系统立即复用其 inode。
      await rename(path, join(dir, 'moved.txt'));
      if (change === '同名替换') await writeFile(path, 'data');
      if (change === '替换为目录') await mkdir(path);
    }
    await assert.rejects(downloads.resolve(id));
  });
}

test('清理记录不删除已保存文件，退出时仅清理未完成的临时文件', async t => {
  const { downloads, dir, path, id } = await setup(t);
  await downloads.begin(id, path);
  await downloads.write(id, 0, Buffer.from('done'));
  await downloads.commit(id, 4);
  const another = randomUUID();
  const second = join(dir, 'second.txt');
  await downloads.begin(another, second);
  await downloads.commit(another, 0);
  downloads.forget([id]);
  await assert.rejects(downloads.resolve(id));
  assert.equal(await readFile(path, 'utf8'), 'done');
  assert.equal(await downloads.resolve(another), second);
  const pending = randomUUID();
  await downloads.begin(pending, join(dir, 'pending.txt'));
  await downloads.write(pending, 0, Uint8Array.of(42));
  await downloads.dispose();
  assert.deepEqual((await readdir(dir)).sort(), [basename(path), basename(second)].sort());
  assert.equal(await readFile(path, 'utf8'), 'done');
});

test('保存途中目标被其他程序修改时不覆盖，取消仍可清理临时文件', async t => {
  const { downloads, path, id, dir } = await setup(t);
  await writeFile(path, 'original');
  await downloads.begin(id, path);
  await downloads.write(id, 0, Buffer.from('new'));
  await rename(path, join(dir, 'previous.txt'));
  await writeFile(path, 'different');
  await assert.rejects(downloads.commit(id, 3), /变化/);
  await downloads.abort(id);
  assert.equal(await readFile(path, 'utf8'), 'different');
  assert.deepEqual((await readdir(dir)).sort(), ['previous.txt', basename(path)].sort());
});

test('拒绝越界写入和重复分块，避免下载结果产生空洞或重复数据', async t => {
  const { downloads, id, path } = await setup(t);
  await downloads.begin(id, path);
  await assert.rejects(downloads.write(id, 10, Uint8Array.of(1)), /位置/);
  await downloads.write(id, 0, Uint8Array.of(2));
  await assert.rejects(downloads.write(id, 0, Uint8Array.of(1)), /位置/);
  await downloads.commit(id, 1);
  assert.deepEqual(await readFile(path), Buffer.from([2]));
});

const noPrompt = async (): Promise<never> => assert.fail('没有预期的同名冲突');

test('目录授权可创建空目录及深层文件，释放后仅允许已有任务继续写入和定位', async t => {
  const { downloads, dir, id } = await setup(t);
  const token = await downloads.chooseDirectory(dir);
  assert.ok(!token.includes(dir));
  await Promise.all([
    downloads.ensureDirectory(token, '资料/空目录'),
    downloads.ensureDirectory(token, '资料/空目录'),
  ]);
  assert.deepEqual(await readdir(join(dir, '资料', '空目录')), []);
  assert.equal(await downloads.beginInDirectory(id, token, '资料/甲/深层/a.txt', noPrompt), 'a.txt');
  downloads.releaseDirectory(token);
  await assert.rejects(downloads.ensureDirectory(token, '过期'), /失效/);
  await assert.rejects(downloads.beginInDirectory(randomUUID(), token, 'b', noPrompt), /失效/);
  await downloads.write(id, 0, Buffer.from('abc'));
  await downloads.commit(id, 3);
  assert.equal(await downloads.resolve(id), join(dir, '资料', '甲', '深层', 'a.txt'));
  assert.equal(await readFile(await downloads.resolve(id), 'utf8'), 'abc');
});

test('同批冲突按顺序询问，选择全部跳过不会写入临时文件，其他批次重新询问', async t => {
  const { downloads, dir } = await setup(t);
  const token = await downloads.chooseDirectory(dir);
  const names = ['a', 'b'];
  await Promise.all(names.map(name => writeFile(join(dir, name), 'old')));
  let prompts = 0;
  const skip = async () => {
    prompts++;
    await new Promise(resolve => setImmediate(resolve));
    return { action: 'skip' as const, applyToAll: true };
  };
  const started = await Promise.all(names.map(name => downloads.beginInDirectory(randomUUID(), token, name, skip)));
  assert.deepEqual(started, [null, null]);
  assert.equal(prompts, 1);
  const other = await downloads.chooseDirectory(dir);
  assert.equal(await downloads.beginInDirectory(randomUUID(), other, 'a', skip), null);
  assert.equal(prompts, 2);
  assert.deepEqual((await readdir(dir)).sort(), names);
  assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'old');
});

test('自动重命名避开本地已有、同批已完成及正在下载的文件，失败重试可复用原名', async t => {
  const { downloads, dir } = await setup(t);
  const token = await downloads.chooseDirectory(dir);
  await writeFile(join(dir, 'test.tar.gz'), 'old');
  await writeFile(join(dir, 'test.tar (1).gz'), 'older');
  assert.equal(await downloads.beginInDirectory('a', token, 'test.tar.gz', async () =>
    ({ action: 'rename', applyToAll: false })), 'test.tar (2).gz');
  assert.equal(await downloads.beginInDirectory('b', token, 'test.tar (2).gz', noPrompt), 'test.tar (2) (1).gz');
  await downloads.abort('b');
  await downloads.commit('a', 0);
  assert.equal(await downloads.beginInDirectory('b', token, 'test.tar (2).gz', noPrompt), 'test.tar (2) (1).gz');
  await downloads.commit('b', 0);
  assert.equal(await readFile(join(dir, 'test.tar.gz'), 'utf8'), 'old');
  assert.equal(await readFile(join(dir, 'test.tar (1).gz'), 'utf8'), 'older');
});

test('覆盖只在提交后替换原件，全部覆盖遇到文件夹仍需另选处理方式', async t => {
  const { downloads, dir } = await setup(t);
  const token = await downloads.chooseDirectory(dir);
  for (const name of ['a', 'b']) await writeFile(join(dir, name), 'old');
  await mkdir(join(dir, 'folder'));
  await downloads.beginInDirectory('a', token, 'a', async isFolder => {
    assert.equal(isFolder, false);
    return { action: 'overwrite', applyToAll: true };
  });
  await downloads.abort('a');
  assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'old');
  await downloads.beginInDirectory('b', token, 'b', noPrompt);
  await downloads.write('b', 0, Buffer.from('new'));
  assert.equal(await readFile(join(dir, 'b'), 'utf8'), 'old');
  await downloads.commit('b', 3);
  assert.equal(await readFile(join(dir, 'b'), 'utf8'), 'new');
  assert.equal(await downloads.beginInDirectory('c', token, 'folder', async isFolder => {
    assert.equal(isFolder, true);
    return { action: 'rename', applyToAll: false };
  }), 'folder (1)');
  await downloads.commit('c', 0);
  assert.deepEqual(await readdir(join(dir, 'folder')), []);
});

test('拒绝绝对路径、路径穿越、Windows 设备名及备用数据流，验证前不会创建任何目录', async t => {
  const { downloads, dir, id } = await setup(t);
  const token = await downloads.chooseDirectory(dir);
  for (const key of [
    '', '.', '..', 'a/../b', 'a/./b', '/tmp/data', 'a//b', 'a/', 'a\\..\\b', 'C:/tmp/data',
    'a/CON.txt', 'a/Lpt1', 'aux.', 'a/nul .txt', 'a/PRN', 'a/COM²', 'a/name:stream', 'a/尾空格 ', 'a/\0b',
  ]) {
    await assert.rejects(downloads.ensureDirectory(token, key), /不安全/);
    await assert.rejects(downloads.beginInDirectory(id, token, key, noPrompt), /不安全/);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('目录中出现符号链接时不会沿链接创建子目录或下载文件', async t => {
  const { downloads, dir, id } = await setup(t);
  const root = join(dir, 'root');
  const outside = join(dir, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const token = await downloads.chooseDirectory(root);
  await symlink(outside, join(root, 'link'), 'junction');
  await assert.rejects(downloads.ensureDirectory(token, 'link/child'), /符号链接/);
  await assert.rejects(downloads.beginInDirectory(id, token, 'link/child/file', noPrompt), /符号链接/);
  await assert.rejects(downloads.beginInDirectory(id, token, 'link', noPrompt), /符号链接/);
  assert.deepEqual(await readdir(outside), []);
});

test('用户处理冲突期间原目标被替换，拒绝覆盖新的文件', async t => {
  const { downloads, dir, path, id } = await setup(t);
  const token = await downloads.chooseDirectory(dir);
  await writeFile(path, 'old');
  await assert.rejects(downloads.beginInDirectory(id, token, basename(path), async () => {
    await rename(path, join(dir, 'moved'));
    await writeFile(path, 'changed');
    return { action: 'overwrite', applyToAll: false };
  }), /变化/);
  assert.equal(await readFile(path, 'utf8'), 'changed');
  assert.equal(await downloads.beginInDirectory(id, token, 'other', noPrompt), 'other');
  await downloads.abort(id);
});
