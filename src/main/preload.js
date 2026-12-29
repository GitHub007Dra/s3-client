const { contextBridge, ipcRenderer } = require('electron');

// 只暴露本应用的连接读写，不提供任意通道调用或通用解密能力。
contextBridge.exposeInMainWorld('credentialsStore', {
  load: () => ipcRenderer.invoke('credentials:load'),
  save: (data) => ipcRenderer.invoke('credentials:save', data),
});

require('./s3Preload');

require('./downloadPreload');
