import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';

type ConflictAction = 'skip' | 'rename' | 'overwrite';
type ResolveConflict = (isDirectory: boolean) => Promise<{ action: ConflictAction; applyToAll: boolean }>;

interface Folder {
  path: string;
  stat: BigIntStats;
}

interface DirectoryBatch {
  root: Folder;
  action?: ConflictAction;
  saved: Set<string>;
}

interface Writing {
  parent?: Folder;
  batch?: DirectoryBatch;
  path: string;
  temp: string;
  handle: FileHandle;
  original?: BigIntStats;
  written: number;
}

async function inspect(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function targetKey(path: string) {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? path.normalize('NFC').toLowerCase() : path;
}

// Validate raw S3 components before using any path functions: normalization must
// never turn a malicious key into a different, apparently safe relative path.
function components(path: string) {
  const parts = typeof path === 'string' ? path.split('/') : [];
  if (!parts.length || parts.some(part => !part || /[\\\p{Cc}:*?"<>|]|[. ]$/u.test(part) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part))) {
    throw new Error('对象路径不安全或包含本地不支持的文件名');
  }
  return parts;
}

async function checkFolder(path: string, expected?: BigIntStats): Promise<Folder> {
  const stat = await inspect(path);
  if (!stat?.isDirectory() || (expected && !sameFile(stat, expected)) ||
    targetKey(await realpath(path)) !== targetKey(path)) {
    throw new Error('下载目录已变更、不是文件夹或包含符号链接');
  }
  return { path, stat };
}

async function createFolders(root: Folder, parts: string[]) {
  let parent = await checkFolder(root.path, root.stat);
  for (const part of parts) {
    const path = join(parent.path, part);
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // Never pass an unchecked intermediate symlink or junction to recursive mkdir.
    parent = await checkFolder(path);
  }
  return parent;
}

function unchanged(original: BigIntStats | undefined, current: BigIntStats | undefined) {
  return original ? current && sameFile(original, current) && original.mtimeNs === current.mtimeNs : !current;
}

// All paths stay in the main process and originate in the native save dialog.
export class LocalDownloads {
  private writing = new Map<string, Writing>();
  private completed = new Map<string, { path: string; stat: BigIntStats }>();
  private busy = new Map<string, Promise<unknown>>();
  private directories = new Map<string, DirectoryBatch>();
  private reservations = Promise.resolve();
  private targets = new Set<string>();
  private disposed = false;

  private async run<T>(id: string, action: () => Promise<T>) {
    if (this.disposed || this.busy.has(id)) throw new Error('下载任务不可用或正在写入');
    const work = action();
    this.busy.set(id, work);
    try {
      return await work;
    } finally {
      this.busy.delete(id);
    }
  }

  async chooseDirectory(selected: string) {
    if (!isAbsolute(selected)) throw new Error('保存位置无效');
    const root = await checkFolder(await realpath(selected));
    if (this.disposed) throw new Error('下载会话已关闭');
    const token = randomUUID();
    this.directories.set(token, { root, saved: new Set() });
    return token;
  }

  private directory(token: string) {
    const batch = this.directories.get(token);
    if (!batch) throw new Error('下载目录已失效，请重新选择');
    return batch;
  }

  releaseDirectory(token: string) {
    this.directories.delete(token);
  }

  async ensureDirectory(token: string, relativePath: string) {
    await createFolders(this.directory(token).root, components(relativePath));
  }

  beginInDirectory(id: string, token: string, relativePath: string, ask: ResolveConflict) {
    return this.run(id, async () => {
      // Serialize name reservations and prompts, not the file transfers themselves.
      const reservation = this.reservations.then(async () => {
        const batch = this.directory(token);
        const parts = components(relativePath);
        const leaf = parts.pop()!;
        const parent = await createFolders(batch.root, parts);
        const extension = extname(leaf);
        const stem = leaf.slice(0, leaf.length - extension.length);
        for (let i = 0; ; i++) {
          const name = i ? `${stem} (${i})${extension}` : leaf;
          const path = join(parent.path, name);
          const key = targetKey(path);
          if (this.targets.has(key) || batch.saved.has(key)) continue;
          const original = await inspect(path);
          if (original) {
            if (i) continue;
            if (!original.isFile() && !original.isDirectory()) {
              throw new Error('下载位置为符号链接或特殊文件');
            }
            let action = batch.action;
            if (!action || (original.isDirectory() && action === 'overwrite')) {
              const choice = await ask(original.isDirectory());
              action = choice.action;
              if (choice.applyToAll) batch.action = action;
            }
            if (action === 'skip') return null;
            if (action === 'rename') continue;
            if (!original.isFile()) throw new Error('不能覆盖本地文件夹');
          }
          this.directory(token);
          await this.stage(id, path, { original, parent, batch });
          return name;
        }
      });
      this.reservations = reservation.then(() => {}, () => {});
      return reservation;
    });
  }

  begin(id: string, selected: string) {
    return this.run(id, async () => {
      if (!isAbsolute(selected)) throw new Error('保存位置无效');
      const path = join(await realpath(dirname(selected)), basename(selected));
      await this.stage(id, path);
    });
  }

  private async stage(id: string, path: string, approved?: {
    original?: BigIntStats; parent: Folder; batch: DirectoryBatch;
  }) {
    if (this.writing.has(id) || this.completed.has(id)) throw new Error('下载任务重复');
    const key = targetKey(path);
    if (this.targets.has(key)) throw new Error('另一个任务正在下载到该位置，请选择其他文件名');
    this.targets.add(key);
    try {
      // The parent or the target may have changed while the conflict dialog was open.
      if (approved) await checkFolder(approved.parent.path, approved.parent.stat);
      const original = await inspect(path);
      if (approved && !unchanged(approved.original, original)) throw new Error('保存位置的文件已发生变化，请重新选择');
      if (original && !original.isFile()) throw new Error('请选择普通文件作为下载目标');
      // Same directory ensures atomic rename, even when saving to another volume.
      const temp = join(dirname(path), '.s3client-' + randomUUID() + '.part');
      const handle = await open(temp, 'wx', 0o600);
      this.writing.set(id, { ...approved, path, temp, handle, original, written: 0 });
    } catch (error) {
      this.targets.delete(key);
      throw error;
    }
  }

  private pending(id: string) {
    const job = this.writing.get(id);
    if (!job) throw new Error('下载写入任务不存在');
    return job;
  }

  write(id: string, position: number, bytes: Uint8Array) {
    return this.run(id, async () => {
      const job = this.pending(id);
      if (job.written !== position || !(bytes instanceof Uint8Array) || bytes.length > 1024 * 1024) {
        throw new Error('下载分块位置或大小无效');
      }
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await job.handle.write(bytes, offset, bytes.length - offset, position + offset);
        if (!bytesWritten) throw new Error('无法写入本地文件');
        offset += bytesWritten;
      }
      job.written += offset;
    });
  }

  reset(id: string) {
    return this.run(id, async () => {
      const job = this.pending(id);
      await job.handle.truncate(0);
      job.written = 0;
    });
  }

  commit(id: string, total: number) {
    return this.run(id, async () => {
      const { original, path, temp, handle, written, parent, batch } = this.pending(id);
      const stat = await handle.stat({ bigint: true });
      if (total !== written || stat.size !== BigInt(total)) throw new Error('本地下载长度不匹配');
      if (parent) await checkFolder(parent.path, parent.stat);
      await handle.close();
      const [current, staged] = await Promise.all([inspect(path), inspect(temp)]);
      if (!staged?.isFile() || !sameFile(stat, staged) || staged.size !== stat.size ||
          !unchanged(original, current)) {
        throw new Error('保存位置的文件已发生变化，请重新选择');
      }
      await rename(temp, path);
      batch?.saved.add(targetKey(path));
      this.completed.set(id, { path, stat });
      this.writing.delete(id);
      this.targets.delete(targetKey(path));
    });
  }

  async abort(id: string) {
    await this.busy.get(id)?.catch(() => {});
    const job = this.writing.get(id);
    if (!job) return;
    this.writing.delete(id);
    this.targets.delete(targetKey(job.path));
    try {
      await job.handle.close();
    } finally {
      if (job.parent) await checkFolder(job.parent.path, job.parent.stat);
      await unlink(job.temp);
    }
  }

  async resolve(id: string): Promise<string> {
    const saved = this.completed.get(id);
    if (!saved) throw new Error('下载记录已失效，请重新下载');
    const current = await inspect(saved.path);
    if (!current?.isFile() || !sameFile(saved.stat, current)) {
      throw new Error('本地文件已移动、删除或被替换，请检查保存位置');
    }
    return saved.path;
  }

  forget(ids: string[]) {
    for (const id of ids) this.completed.delete(id);
  }

  async dispose() {
    this.disposed = true;
    this.directories.clear();
    await Promise.allSettled(this.busy.values());
    this.completed.clear();
    await Promise.allSettled([...this.writing.keys()].map(id => this.abort(id)));
  }
}
