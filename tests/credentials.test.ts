import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { assertKeychainAvailable, CredentialVault, verifySender } from '../src/main/credentials';
import { StorageService } from '../src/renderer/services/storageService';
import reducer, { deleteItem, setCurrentConnection, setItems } from '../src/renderer/store/slices/connectionsSlice';
import { parseConnections } from '../src/shared/credentials';

const config = {
  id: 'example', name: '离线示例', endpoint: 'https://example.invalid',
  access_key: 'fake-access', secret_key: 'fake-secret', session_token: 'fake-token',
};
const legacy = JSON.stringify([config]);
const tree = JSON.stringify([
  { type: 'folder', name: '目录', id: 'folder' },
  { type: 'connection', name: config.name, id: config.id, connection: config, parentId: 'folder' },
]);

// 模拟系统密钥库，磁盘只存索引，不触碰真实凭证和电子钥匙串。
function makeVault(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 's3-client-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries: string[] = [];
  const keychain = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptString: (value: string) => Buffer.from([entries.push(value) - 1]),
    decryptString: (data: Buffer) => entries[data[0]],
  };
  const filename = join(dir, 'connections.enc');
  const vault = new CredentialVault(filename, keychain);
  const bridge = { load: async () => vault.load(), save: async (value: string) => vault.save(value) };
  return { dir, keychain, filename, vault, bridge };
}

function mockLegacy(t: TestContext, initial: string | null) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let value = initial;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: {
      getItem: () => value,
      setItem: () => assert.fail('Cannot write credentials to localStorage'),
      removeItem: () => { value = null; },
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  return () => value;
}

test('首次启动迁移扁平连接，重启恢复凭证和日期，后续修改不写入明文', async t => {
  const { filename, bridge, vault } = makeVault(t);
  const original = mockLegacy(t, legacy);
  const session = await StorageService.openConnections(bridge);
  assert.equal(session.warning, undefined);
  assert.equal(original(), null);
  assert.equal(vault.load(), legacy);
  assert.equal(readFileSync(filename).includes('fake-secret'), false);
  assert.equal(session.items[0].connection?.secretAccessKey, config.secret_key);
  assert.equal(session.items[0].connection?.sessionToken, config.session_token);
  assert.ok(session.items[0].createdAt instanceof Date);
  assert.ok(session.save);
  await session.save(parseConnections(tree));
  const restored = await StorageService.openConnections(bridge);
  assert.equal(restored.items[1].parentId, 'folder');
  assert.equal(restored.items[1].connection?.accessKeyId, config.access_key);
  assert.equal(original(), null);
});

test('Linux basic_text 和未就绪的服务禁止落盘', t => {
  const { keychain, vault, dir } = makeVault(t);
  for (const backend of ['basic_text', 'unknown'] as const) {
    assert.throws(() => assertKeychainAvailable({ ...keychain, getSelectedStorageBackend: () => backend }, 'linux'));
  }
  keychain.isEncryptionAvailable = () => false;
  assert.throws(() => vault.save(legacy));
  assert.deepEqual(readdirSync(dir), []);
});

test('临时密文校验失败不覆盖原始连接，清理临时文件', t => {
  const { keychain, vault, dir } = makeVault(t);
  vault.save(tree);
  const decrypt = keychain.decryptString;
  keychain.decryptString = () => 'corrupt';
  assert.throws(() => vault.save(legacy));
  keychain.decryptString = decrypt;
  assert.equal(vault.load(), tree);
  assert.deepEqual(readdirSync(dir), ['connections.enc']);
});

test('系统密钥服务故障或缺少 preload 时只在内存内使用连接，保留待迁移的数据', async t => {
  const { keychain, bridge } = makeVault(t);
  const original = mockLegacy(t, tree);
  keychain.isEncryptionAvailable = () => false;
  for (const api of [bridge, undefined]) {
    const session = await StorageService.openConnections(api);
    assert.match(session.warning ?? '', /仅在本次会话/);
    assert.equal(session.save, undefined);
    assert.equal(session.items.length, 2);
    assert.equal(original(), tree);
  }
});

test('迁移读回不一致时保留原文且禁止继续覆盖', async t => {
  const original = mockLegacy(t, legacy);
  const { bridge } = makeVault(t);
  const session = await StorageService.openConnections({ ...bridge, load: async () => null });
  assert.equal(session.save, undefined);
  assert.ok(session.warning);
  assert.equal(original(), legacy);
});

test('加密数据与旧版明文内容冲突时保留两份并提示', async t => {
  const { bridge, vault } = makeVault(t);
  const original = mockLegacy(t, legacy);
  vault.save(tree);
  const session = await StorageService.openConnections(bridge);
  assert.match(session.warning ?? '', /内容不同/);
  assert.equal(session.items.length, 2);
  assert.equal(original(), legacy);
  assert.equal(vault.load(), tree);
});

test('旧版配置损坏时保留原文，避免空列表覆盖', async t => {
  const { bridge, vault } = makeVault(t);
  const original = mockLegacy(t, '[{}]');
  const session = await StorageService.openConnections(bridge);
  assert.equal(session.save, undefined);
  assert.equal(original(), '[{}]');
  assert.equal(vault.load(), null);
});

test('删除目录后清除其子连接的选中状态', () => {
  const loaded = reducer(undefined, setItems(parseConnections(tree)));
  const active = reducer(loaded, setCurrentConnection(config.id));
  const deleted = reducer(active, deleteItem('folder'));
  assert.equal(deleted.currentConnectionId, null);
  assert.deepEqual(deleted.items, []);
});

test('拒绝来自其他窗口、子框架或非应用页面的 IPC', () => {
  const url = 'file:///demo/renderer/index.html';
  const mainFrame = { url };
  const sender = { mainFrame };
  const event = { sender, senderFrame: mainFrame };
  assert.doesNotThrow(() => verifySender(event, sender, url));
  assert.throws(() => verifySender(event, undefined, url));
  assert.throws(() => verifySender({ ...event, sender: {} }, sender, url));
  assert.throws(() => verifySender({ ...event, senderFrame: null }, sender, url));
  assert.throws(() => verifySender({ ...event, senderFrame: { url } }, sender, url));
  mainFrame.url = 'file:///demo/untrusted.html';
  assert.throws(() => verifySender(event, sender, url));
});

test('localStorage 不可用时仍可加载加密配置', async t => {
  const { bridge, vault } = makeVault(t);
  mockLegacy(t, null);
  globalThis.localStorage.getItem = () => { throw new Error('Unavailable'); };
  vault.save(tree);
  const session = await StorageService.openConnections(bridge);
  assert.equal(session.items.length, 2);
  assert.ok(session.save);
  assert.match(session.warning ?? '', /检查旧版明文/);
});
