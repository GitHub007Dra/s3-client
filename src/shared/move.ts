export const MOVE_CONFLICT = '目标目录已存在同名文件或文件夹，请选择其他目录';

// S3 keys are not filesystem paths. Preserve spaces, repeated separators and
// literal percent escapes. A directory key ends in "/", and root is "".
function entryName(key: string) {
  const end = key.endsWith('/') ? key.length - 1 : key.length;
  const start = key.lastIndexOf('/', end - 1) + 1;
  if (start >= end) throw new Error('无法移动根目录或未命名项目');
  return key.slice(start);
}

export function assertMoveKeys(sourceKey: string, destinationKey: string) {
  if (typeof sourceKey !== 'string' || typeof destinationKey !== 'string') {
    throw new Error('移动路径无效');
  }
  if (entryName(sourceKey) !== entryName(destinationKey)) {
    throw new Error('移动时需要保留原名称和类型');
  }
  if (sourceKey === destinationKey) throw new Error('请选择其他目录');
  if (sourceKey.endsWith('/') && destinationKey.startsWith(sourceKey)) {
    throw new Error('不能将文件夹移入自身或其子目录');
  }
  for (const key of [sourceKey, destinationKey]) {
    if (key.split('/').some(segment => segment === '.' || segment === '..')) {
      throw new Error('无法安全移动路径包含独立 . 或 .. 的对象');
    }
    if (new TextEncoder().encode(key).byteLength > 1024) {
      throw new Error('移动后的对象路径不能超过 1024 字节');
    }
  }
}

export function moveDestination(sourceKey: string, targetDirectory: string) {
  if (targetDirectory !== '' && !targetDirectory.endsWith('/')) {
    throw new Error('请选择有效的目标目录');
  }
  const destination = targetDirectory + entryName(sourceKey);
  assertMoveKeys(sourceKey, destination);
  return destination;
}
