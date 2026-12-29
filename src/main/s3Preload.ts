import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { DesktopS3 } from '../shared/s3Api';

// Never expose an arbitrary IPC channel or a renderer-supplied filesystem path.
const desktopS3: DesktopS3 = {
  connect: config => ipcRenderer.invoke('s3:connect', config),
  disconnect: id => ipcRenderer.invoke('s3:disconnect', id),
  listBuckets: id => ipcRenderer.invoke('s3:listBuckets', id),
  listObjects: (...args) => ipcRenderer.invoke('s3:listObjects', ...args),
  headObject: (...args) => ipcRenderer.invoke('s3:headObject', ...args),
  putObject: (...args) => ipcRenderer.invoke('s3:putObject', ...args),
  deleteObject: (...args) => ipcRenderer.invoke('s3:deleteObject', ...args),
  deleteFolder: (...args) => ipcRenderer.invoke('s3:deleteFolder', ...args),
  getPresignedUrl: (...args) => ipcRenderer.invoke('s3:getPresignedUrl', ...args),
  readChunk: (...args) => ipcRenderer.invoke('s3:readChunk', ...args),
  abort: id => ipcRenderer.invoke('s3:abort', id),
  async upload(id, connectionId, bucket, key, file, progress) {
    const path = webUtils.getPathForFile(file);
    if (!path) throw new Error('请重新选择本地文件');
    const channel = 's3:progress:' + id;
    const listener = (_event: IpcRendererEvent, loaded: number) => progress(loaded);
    ipcRenderer.on(channel, listener);
    try {
      return await ipcRenderer.invoke('s3:upload', id, connectionId, bucket, key, path, file.size, file.lastModified);
    } finally {
      ipcRenderer.off(channel, listener);
    }
  },
};
contextBridge.exposeInMainWorld('desktopS3', desktopS3);
