type UploadSource = File | FileSystemEntry;
type Upload = (file: File, connectionId: string, bucket: string, key: string) => Promise<unknown>;
type Destination = { connectionId: string; bucket: string; prefix: string };
interface UploadSummary {
  succeeded: number;
  failed: number;
  stopped: number;
  firstError?: string;
}

interface Batch extends Destination {
  upload: Upload;
  result: UploadSummary;
  pending: number;
  discovered: number;
  scanned: boolean;
  resolve: (result: UploadSummary) => void;
}

interface QueuedFile {
  id: string;
  key: string;
  fileName: string;
}

interface Job {
  batch: Batch;
  source: File | FileSystemFileEntry;
  target: string;
  item: QueuedFile;
  cancelled?: boolean;
}

interface QueueSnapshot {
  scanning: boolean;
  discovered: number;
  waiting: readonly QueuedFile[];
}

// 同一窗口内的选择和拖放共用两个上传名额。同一目标始终按入队顺序覆盖。
const active = new Set<string>();
const waiting = new Map<string, Job>();
const listeners = new Set<() => void>();
let snapshot: QueueSnapshot | undefined;
let notification: ReturnType<typeof setTimeout> | undefined;
let scanning = 0;
let discovered = 0;
let nextId = 0;

export function subscribeUploadQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getUploadQueueSnapshot(): QueueSnapshot {
  return snapshot ??= {
    scanning: scanning > 0, discovered,
    waiting: Array.from(waiting.values(), job => job.item),
  };
}

// 扫描中的连续入队合并通知；快照仅在界面实际读取时生成。
function changed(immediate = false) {
  snapshot = undefined;
  if (!listeners.size) return;
  if (immediate) {
    clearTimeout(notification);
    notify();
  } else {
    notification ??= setTimeout(notify, 32);
  }
}

function notify() {
  notification = undefined;
  for (const listener of listeners) listener();
}

const batches = new Map<Destination, UploadSource[]>();
const inFlight = new Set<{ connectionId: string; bucket: string; key: string }>();
let enumeration = Promise.resolve();

// 传输中心的重试不会重新入队。单独登记实际写入，按任务释放同名目标。
export function trackUpload(connectionId: string, bucket: string, key: string) {
  const target = { connectionId, bucket, key };
  inFlight.add(target);
  return () => inFlight.delete(target);
}

export function isUploadingBatch(connectionId: string): boolean {
  return Array.from(batches.keys()).some(batch => batch.connectionId === connectionId) ||
    Array.from(inFlight).some(target => target.connectionId === connectionId);
}

// A directory scan may still produce more uploads under a key being moved.
export function overlapsUpload(connectionId: string, bucket: string, key: string) {
  const matches = (path: string) => path === key || (key.endsWith('/') && path.startsWith(key));
  for (const target of inFlight) {
    if (target.connectionId === connectionId && target.bucket === bucket && matches(target.key)) return true;
  }
  for (const [batch, entries] of batches) {
    if (batch.connectionId !== connectionId || batch.bucket !== bucket) continue;
    if (entries.some(entry => {
      const directory = 'isDirectory' in entry && entry.isDirectory;
      const name = 'webkitRelativePath' in entry ? entry.webkitRelativePath || entry.name : entry.name;
      const path = batch.prefix + name + (directory ? '/' : '');
      return matches(path) || (directory && key.startsWith(path));
    })) return true;
  }
  return false;
}

function recordError(batch: Batch, name: string, error: unknown) {
  const { result } = batch;
  if (error instanceof Error && error.name === 'AbortError') {
    result.stopped++;
  } else {
    result.failed++;
    result.firstError ??= name + ' — ' + (error instanceof Error ? error.message : '读取或上传失败');
  }
}

function finishIfDone(batch: Batch) {
  if (!batch.scanned || batch.pending) return;
  batches.delete(batch);
  batch.resolve(batch.result);
}

export function cancelQueuedUpload(id: string): void {
  const job = waiting.get(id);
  if (!job) return;
  waiting.delete(id);
  job.cancelled = true;
  job.batch.result.stopped++;
  job.batch.pending--;
  finishIfDone(job.batch);
  changed(true);
}

async function start(job: Job) {
  const { batch, source, target, item } = job;
  active.add(target);
  try {
    // 拿到上传名额后才打开本地文件并检查可读性。
    const file = await ('isFile' in source
      ? new Promise<File>((resolve, reject) => source.file(resolve, reject))
      : source);
    if (job.cancelled) return;
    await file.slice(0, 1).arrayBuffer();
    if (job.cancelled) return;
    // 打开和检查文件期间仍可取消，直到上传服务接手并创建传输任务。
    waiting.delete(item.id);
    changed();
    await batch.upload(file, batch.connectionId, batch.bucket, item.key);
    batch.result.succeeded++;
  } catch (error) {
    if (!job.cancelled) {
      if (waiting.delete(item.id)) changed();
      recordError(batch, item.key.slice(batch.prefix.length), error);
    }
  } finally {
    active.delete(target);
    if (!job.cancelled) {
      batch.pending--;
      finishIfDone(batch);
    }
    // 只补当前空出的名额，跳过另一条传输正在写入的同名目标。
    for (const next of waiting.values()) {
      if (active.has(next.target)) continue;
      void start(next);
      break;
    }
  }
}

function enqueue(batch: Batch, source: Job['source'], relativePath: string) {
  const key = batch.prefix + relativePath;
  const target = JSON.stringify([batch.connectionId, batch.bucket, key]);
  const item = { id: `queued-${++nextId}`, key, fileName: source.name };
  const job = { batch, source, target, item };
  batch.pending++;
  batch.discovered++;
  discovered++;
  waiting.set(item.id, job);
  changed();
  // 有空位时，之前仍在等待的项一定与正在上传的目标同名。
  if (active.size < 2 && !active.has(target)) void start(job);
}

// DataTransfer 在 drop 回调返回后即不可访问，先同步取得所有入口。
export function snapshotDrop(data: DataTransfer): UploadSource[] {
  const entries: UploadSource[] = [];
  for (const item of Array.from(data.items)) {
    const entry = item.webkitGetAsEntry?.() ?? item.getAsFile();
    if (entry) entries.push(entry);
  }
  return entries.length ? entries : Array.from(data.files);
}

async function walk(batch: Batch, sources: UploadSource[], path = ''): Promise<void> {
  for (const entry of sources) {
    try {
      if (!('isDirectory' in entry)) {
        enqueue(batch, entry, entry.webkitRelativePath || entry.name);
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        while (true) {
          const children = await new Promise<FileSystemEntry[]>((resolve, reject) =>
            reader.readEntries(resolve, reject));
          if (!children.length) break;
          await walk(batch, children, path + entry.name + '/');
        }
      } else if (entry.isFile) {
        enqueue(batch, entry as FileSystemFileEntry, path + entry.name);
      }
    } catch (error) {
      recordError(batch, path + entry.name, error);
    }
  }
}

export function uploadBatch(destination: Destination, sources: UploadSource[], upload: Upload) {
  return new Promise<UploadSummary>(resolve => {
    const batch: Batch = {
      ...destination, upload, result: { succeeded: 0, failed: 0, stopped: 0 },
      pending: 0, discovered: 0, scanned: false, resolve,
    };
    batches.set(batch, sources);
    scanning++;
    changed();

    // 按批次先后扫描，后拖入的同名文件不能抢先写入。只等待遍历，不等待上传。
    enumeration = enumeration.then(async () => {
      try {
        await walk(batch, sources);
      } catch (error) {
        recordError(batch, batch.prefix, error);
      } finally {
        batch.scanned = true;
        scanning--;
        discovered -= batch.discovered;
        finishIfDone(batch);
        changed(true);
      }
    });
  });
}
