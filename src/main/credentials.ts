import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { SafeStorage } from 'electron';
import { parseConnections } from '../shared/credentials';

type Keychain = Pick<SafeStorage,
  'isEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptString' | 'decryptString'>;

// 仅允许当前窗口的顶层、预期页面访问主进程能力。
export function verifySender(
  event: { sender: object; senderFrame: { url: string } | null },
  contents: { mainFrame: { url: string } } | undefined,
  entryURL: string,
) {
  if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== entryURL) {
    throw new Error('Untrusted IPC sender');
  }
}

const HEADER = 's3-client/connections/v1\n';

export function assertKeychainAvailable(keychain: Keychain, platform = process.platform) {
  if (!keychain.isEncryptionAvailable() ||
      (platform === 'linux' && ['basic_text', 'unknown'].includes(keychain.getSelectedStorageBackend()))) {
    throw new Error('System keychain unavailable');
  }
}

// 仅用于少量连接配置。先验证临时文件，再原子替换，失败时原有文件不变。
export class CredentialVault {
  private readonly filename: string;
  private readonly keychain: Keychain;

  constructor(filename: string, keychain: Keychain) {
    this.filename = filename;
    this.keychain = keychain;
  }

  load(): string | null {
    assertKeychainAvailable(this.keychain);
    let encrypted: Buffer;
    try {
      encrypted = readFileSync(this.filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const text = this.keychain.decryptString(encrypted);
    if (!text.startsWith(HEADER)) throw new Error('Invalid credential file');
    const data = text.slice(HEADER.length);
    parseConnections(data);
    return data;
  }

  save(data: string): void {
    assertKeychainAvailable(this.keychain);
    if (typeof data !== 'string') throw new Error('Invalid credential payload');
    parseConnections(data);
    const text = HEADER + data;
    const encrypted = this.keychain.encryptString(text);
    const temp = this.filename + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600, flush: true });
      if (this.keychain.decryptString(readFileSync(temp)) !== text) {
        throw new Error('Credential verification failed');
      }
      renameSync(temp, this.filename);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
