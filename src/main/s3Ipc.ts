import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { S3ClientManager } from '../shared/s3-client';
import type { DesktopS3 } from '../shared/s3Api';
import { readChunk, uploadFile } from './s3Transfers';

export function registerS3(assertTrustedSender: (event: IpcMainInvokeEvent) => void) {
  const manager = S3ClientManager.getInstance();
  const running = new Map<string, AbortController>();
  const windows = new WeakSet<WebContents>();
  const connections = new Set<string>();

  function verify(event: IpcMainInvokeEvent) {
    assertTrustedSender(event);
    if (windows.has(event.sender)) return;
    windows.add(event.sender);
    const cleanup = () => {
      for (const controller of running.values()) controller.abort();
      for (const id of connections) manager.disconnect(id);
      connections.clear();
    };
    event.sender.on('did-start-loading', cleanup);
    event.sender.once('destroyed', cleanup);
  }

  async function run<T>(id: string, operation: (signal: AbortSignal) => Promise<T>) {
    if (running.has(id)) throw new Error('传输请求重复');
    const controller = new AbortController();
    running.set(id, controller);
    try {
      return await operation(controller.signal);
    } finally {
      running.delete(id);
    }
  }

  // Register only the operations used by the client, never arbitrary SDK commands.
  const handlers: Omit<DesktopS3, 'upload' | 'readChunk'> = {
    async connect(config) {
      if (!config.id || !config.endpoint || !config.accessKeyId || !config.secretAccessKey) {
        throw new Error('连接配置不完整');
      }
      await manager.connect(config);
      connections.add(config.id);
    },
    async disconnect(id) {
      connections.delete(id);
      manager.disconnect(id);
    },
    listBuckets: id => manager.listBuckets(id),
    listObjects: (...args) => manager.listObjects(...args),
    moveObject: (...args) => manager.moveObject(...args),
    headObject: (...args) => manager.headObject(...args),
    putObject: (...args) => manager.putObject(...args),
    deleteObject: (...args) => manager.deleteObject(...args),
    deleteFolder: (...args) => manager.deleteFolder(...args),
    getPresignedUrl: (...args) => manager.getPresignedUrl(...args),
    async abort(id) { running.get(id)?.abort(); },
  };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('s3:' + name, (event, ...args: unknown[]) => {
      verify(event);
      return Reflect.apply(handler, undefined, args);
    });
  }
  function progress(sender: WebContents, id: string) {
    return (loaded: number) => {
      if (sender.isDestroyed()) return;
      try {
        sender.send('s3:progress:' + id, loaded);
      } catch {
        // 窗口可能在发送期间关闭，进度通知失败不能中断 HTTP 流。
      }
    };
  }
  ipcMain.handle('s3:readChunk', (event, id: string, connectionId: string, bucket: string, key: string,
    range: string, ifMatch?: string) => {
    verify(event);
    return run(id, signal => readChunk(manager, signal, connectionId, bucket, key, range, ifMatch,
      progress(event.sender, id)));
  });
  ipcMain.handle('s3:upload', (event, id: string, connectionId: string, bucket: string, key: string,
    path: string, size: number, modified: number) => {
    verify(event);
    return run(id, signal => uploadFile(manager, signal, connectionId, bucket, key, path, size, modified,
      progress(event.sender, id)));
  });
}
