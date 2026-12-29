type UploadSource = File | FileSystemEntry;
type Upload = (file: File, connectionId: string, bucket: string, key: string) => Promise<unknown>;
type Destination = { connectionId: string; bucket: string; prefix: string };
interface UploadSummary {
  succeeded: number;
  failed: number;
  stopped: number;
  firstError?: string;
}

// 同一窗口内的选择和拖放共用两个上传名额。同一目标始终按入队顺序覆盖。
const active = new Set<string>();
const waiting: { target: string; start: () => void }[] = [];
const batches = new Set<Destination>();
let enumeration = Promise.resolve();

export function isUploadingBatch(connectionId: string): boolean {
  return Array.from(batches).some(batch => batch.connectionId === connectionId);
}

function pump() {
  while (active.size < 2) {
    const index = waiting.findIndex(job => !active.has(job.target));
    if (index < 0) return;
    const [job] = waiting.splice(index, 1);
    active.add(job.target);
    job.start();
  }
}

function enqueue(target: string, run: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    waiting.push({
      target,
      start: () => {
        run().then(resolve, reject).finally(() => {
          active.delete(target);
          pump();
        });
      },
    });
    pump();
  });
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

type SourceFile = { file: File; relativePath: string };

async function* walk(
  sources: UploadSource[], onError: (name: string, error: unknown) => void, path = '',
): AsyncGenerator<SourceFile> {
  for (const entry of sources) {
    try {
      if (!('isDirectory' in entry)) {
        yield { file: entry, relativePath: entry.webkitRelativePath || entry.name };
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        while (true) {
          const children = await new Promise<FileSystemEntry[]>((resolve, reject) =>
            reader.readEntries(resolve, reject));
          if (!children.length) break;
          yield* walk(children, onError, path + entry.name + '/');
        }
      } else if (entry.isFile) {
        const file = await new Promise<File>((resolve, reject) =>
          (entry as FileSystemFileEntry).file(resolve, reject));
        // 过滤拖入目录中的不可读文件和特殊条目。
        await file.slice(0, 1).arrayBuffer();
        yield { file, relativePath: path + entry.name };
      }
    } catch (error) {
      onError(path + entry.name, error);
    }
  }
}

export async function uploadBatch(destination: Destination, sources: UploadSource[], upload: Upload) {
  const batch = { ...destination };
  batches.add(batch);
  const { connectionId, bucket, prefix } = batch;
  const result: UploadSummary = { succeeded: 0, failed: 0, stopped: 0 };
  const pending = new Set<Promise<void>>();
  const onError = (name: string, error: unknown) => {
    if (error instanceof Error && error.name === 'AbortError') {
      result.stopped++;
    } else {
      result.failed++;
      result.firstError ??= name + ' — ' + (error instanceof Error ? error.message : '读取或上传失败');
    }
  };

  // 按批次先后枚举，后拖入的同名文件不能抢在前一目录扫描完成前写入。
  // 限制预读数量，避免为整个目录同时创建 File 和 Promise。
  enumeration = enumeration.then(async () => {
    for await (const { file, relativePath } of walk(sources, onError)) {
      if (pending.size >= 16) await Promise.race(pending);
      const key = prefix + relativePath;
      const target = JSON.stringify([connectionId, bucket, key]);
      const job = enqueue(target, async () => {
        await upload(file, connectionId, bucket, key);
        result.succeeded++;
      }).catch(error => onError(relativePath, error)).finally(() => pending.delete(job));
      pending.add(job);
    }
  }).catch(error => onError(prefix, error));

  try {
    await enumeration;
    await Promise.all(pending);
    return result;
  } finally {
    batches.delete(batch);
  }
}
