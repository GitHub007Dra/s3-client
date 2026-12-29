import { contextBridge, ipcRenderer } from 'electron';
import type { DownloadBridge } from '../shared/localDownloads';

const downloads: DownloadBridge = {
  begin: (id, name) => ipcRenderer.invoke('downloads:begin', id, name),
  chooseDirectory: () => ipcRenderer.invoke('downloads:chooseDirectory'),
  ensureDirectory: (token, path) => ipcRenderer.invoke('downloads:ensureDirectory', token, path),
  beginInDirectory: (id, token, path) => ipcRenderer.invoke('downloads:beginInDirectory', id, token, path),
  releaseDirectory: token => ipcRenderer.invoke('downloads:releaseDirectory', token),
  write: (id, position, bytes) => ipcRenderer.invoke('downloads:write', id, position, bytes),
  reset: id => ipcRenderer.invoke('downloads:reset', id),
  commit: (id, total) => ipcRenderer.invoke('downloads:commit', id, total),
  abort: id => ipcRenderer.invoke('downloads:abort', id),
  open: async (id, action) => {
    if (!navigator.userActivation.isActive) throw new Error('请手动点击下载记录打开文件');
    await ipcRenderer.invoke('downloads:open', id, action);
  },
  forget: ids => ipcRenderer.invoke('downloads:forget', ids),
};
contextBridge.exposeInMainWorld('downloads', downloads);
