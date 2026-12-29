import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { DesktopS3 } from '../shared/s3Api';

async function invokeTransfer(
  method: 'readChunk' | 'upload', id: string, progress: ((loaded: number) => void) | undefined, ...args: unknown[]
) {
  const channel = 's3:progress:' + id;
  const listener = (_event: IpcRendererEvent, loaded: number) => progress?.(loaded);
  if (progress) ipcRenderer.on(channel, listener);
  try {
    return await ipcRenderer.invoke('s3:' + method, id, ...args);
  } finally {
    if (progress) ipcRenderer.off(channel, listener);
  }
}

// Never expose an arbitrary IPC channel or a renderer-supplied filesystem path.
const desktopS3: DesktopS3 = {
  connect: config => ipcRenderer.invoke('s3:connect', config),
  disconnect: id => ipcRenderer.invoke('s3:disconnect', id),
  listBuckets: id => ipcRenderer.invoke('s3:listBuckets', id),
  listObjects: (...args) => ipcRenderer.invoke('s3:listObjects', ...args),
  moveObject: (...args) => ipcRenderer.invoke('s3:moveObject', ...args),
  headObject: (...args) => ipcRenderer.invoke('s3:headObject', ...args),
  putObject: (...args) => ipcRenderer.invoke('s3:putObject', ...args),
  deleteObject: (...args) => ipcRenderer.invoke('s3:deleteObject', ...args),
  deleteFolder: (...args) => ipcRenderer.invoke('s3:deleteFolder', ...args),
  getPresignedUrl: (...args) => ipcRenderer.invoke('s3:getPresignedUrl', ...args),
  readChunk: (id, connectionId, bucket, key, range, ifMatch, progress) =>
    invokeTransfer('readChunk', id, progress, connectionId, bucket, key, range, ifMatch),
  abort: id => ipcRenderer.invoke('s3:abort', id),
  async upload(id, connectionId, bucket, key, file, progress) {
    const path = webUtils.getPathForFile(file);
    if (!path) throw new Error('请重新选择本地文件');
    return invokeTransfer('upload', id, progress, connectionId, bucket, key, path, file.size, file.lastModified);
  },
};
contextBridge.exposeInMainWorld('desktopS3', desktopS3);
