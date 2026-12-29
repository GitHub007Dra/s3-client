import { moveDestination, MOVE_CONFLICT } from '../../shared/move';
import type { FileItem } from '../../shared/types';
import type { ObjectsService } from './modules/objects';
import { overlapsUpload } from './uploadQueue';

type Operations = Pick<ObjectsService, 'moveObject' | 'deleteObject' | 'deleteFolder'>;
type Directory = { connectionId: string; bucket: string; prefix: string };
type Request = { items: FileItem[] } & ({ kind: 'delete' } | { kind: 'move'; target: string });
export type BatchProgress = { completed: number; total: number; name: string };
export type BatchIssue = { path: string; reason: string; skipped: boolean };
export type BatchResult = {
  kind: Request['kind'];
  target?: string;
  singleName?: string;
  succeeded: number;
  movedObjects: number;
  issues: BatchIssue[];
};

function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method 's3:[^']+': (?:Error: )?/, '') || '操作失败';
}

export async function runFileBatch(
  service: Operations, { connectionId, bucket, prefix }: Directory, request: Request,
  onProgress: (value: BatchProgress) => void,
): Promise<BatchResult> {
  const { kind, items } = request;
  const target = request.kind === 'move' ? request.target : undefined;
  const result: BatchResult = {
    kind, target, singleName: items.length === 1 ? items[0].name : undefined,
    succeeded: 0, movedObjects: 0, issues: [],
  };

  // 先对整份选择做范围校验。选中的文件夹不能成为其他选中项的目标。
  const seen = new Set<string>();
  const uploading = (path: string) => overlapsUpload(connectionId, bucket, path);
  const plan = items.map(item => {
    const { path, isFolder, name } = item;
    if (!path || path === prefix || path !== prefix + name + (isFolder ? '/' : '') ||
        name.includes('/') || seen.has(path)) {
      throw new Error('选择中有重复或不属于当前目录的项目，请刷新后重新选择');
    }
    seen.add(path);
    // 在确认时就保留上传冲突，避免排队期间上传完成后误操作新内容。
    if (request.kind === 'delete') return { item, kind: request.kind, blocked: uploading(path) };
    const destination = moveDestination(path, request.target);
    return { item, kind: request.kind, destination, blocked: uploading(path) || uploading(destination) };
  });

  // 每个文件夹内部已有并发复制或分批删除。外层串行处理，失败时不重放部分成功的请求。
  for (const [completed, entry] of plan.entries()) {
    const { item } = entry;
    onProgress({ completed, total: plan.length, name: item.name || '(未命名)' });
    try {
      if (entry.blocked) throw new Error('确认操作时相关路径正在上传，请核对上传结果后再操作');
      if (entry.kind === 'move') {
        const { moved } = await service.moveObject(connectionId, bucket, item.path, entry.destination);
        result.movedObjects += moved;
      } else if (item.isFolder) {
        await service.deleteFolder(connectionId, bucket, item.path);
      } else {
        await service.deleteObject(connectionId, bucket, item.path);
      }
      result.succeeded++;
    } catch (error) {
      const reason = errorMessage(error);
      result.issues.push({ path: item.path, reason, skipped: kind === 'move' && reason === MOVE_CONFLICT });
    }
  }
  return result;
}
