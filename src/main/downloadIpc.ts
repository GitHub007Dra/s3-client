import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { basename, join } from 'node:path';
import type { DownloadBridge } from '../shared/localDownloads';
import { LocalDownloads } from './localDownloads';

const executable = /\.(exe|com|cmd|bat|msi|msix|scr|pif|hta|lnk|url|reg|ps1|vbs|js|jse|wsf|jar|command|app|pkg|workflow|scpt|sh|desktop|appimage)$/i;

function suggestedFilename(name: string) {
  // An S3 object key must never provide a directory for the native dialog.
  const leaf = name.split(/[\\/]/).pop()?.replace(/[\p{Cc}:*?"<>|]/gu, '_');
  return !leaf || leaf === '.' || leaf === '..' ? 'download' : leaf;
}

export function registerDownloads(assertTrustedSender: (event: IpcMainInvokeEvent) => void) {
  let session: LocalDownloads | undefined;
  const cleanups = new Set<Promise<void>>();

  function release() {
    if (!session) return;
    const work = session.dispose();
    session = undefined;
    cleanups.add(work);
    void work.finally(() => cleanups.delete(work));
  }

  // A reload loses its in-memory transfer history, including paused writers.
  app.on('will-quit', event => {
    release();
    if (!cleanups.size) return;
    event.preventDefault();
    void Promise.allSettled(cleanups).then(() => app.quit());
  });

  function getSession(event: IpcMainInvokeEvent) {
    assertTrustedSender(event);
    if (!session) {
      session = new LocalDownloads();
      const sender = event.sender;
      const cleanup = () => {
        sender.off('did-start-loading', cleanup);
        sender.off('destroyed', cleanup);
        release();
      };
      sender.once('did-start-loading', cleanup);
      sender.once('destroyed', cleanup);
    }
    return session;
  }

  const handlers: { [K in keyof DownloadBridge]:
    (files: LocalDownloads, event: IpcMainInvokeEvent, ...args: Parameters<DownloadBridge[K]>) => ReturnType<DownloadBridge[K]>
  } = {
    async begin(files, event, id, name) {
      const owner = BrowserWindow.fromWebContents(event.sender);
      if (!owner) throw new Error('保存窗口已关闭');
      const choice = await dialog.showSaveDialog(owner, {
        title: '保存下载文件',
        defaultPath: join(app.getPath('downloads'), suggestedFilename(name)),
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      if (choice.canceled || !choice.filePath || session !== files) return null;
      await files.begin(id, choice.filePath);
      return basename(choice.filePath);
    },
    async chooseDirectory(files, event) {
      const owner = BrowserWindow.fromWebContents(event.sender);
      if (!owner) throw new Error('保存窗口已关闭');
      const choice = await dialog.showOpenDialog(owner, {
        title: '选择下载文件夹',
        defaultPath: app.getPath('downloads'),
        buttonLabel: '下载到此处',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (choice.canceled || !choice.filePaths[0] || session !== files) return null;
      return files.chooseDirectory(choice.filePaths[0]);
    },
    ensureDirectory: (files, _event, token, path) => files.ensureDirectory(token, path),
    beginInDirectory: (files, event, id, token, path) =>
      files.beginInDirectory(id, token, path, async isDirectory => {
        const owner = BrowserWindow.fromWebContents(event.sender);
        if (!owner || session !== files) throw new Error('保存窗口已关闭');
        const { response, checkboxChecked } = await dialog.showMessageBox(owner, {
          type: 'question',
          buttons: isDirectory ? ['跳过', '自动重命名'] : ['跳过', '自动重命名', '覆盖'],
          defaultId: 0, cancelId: 0, noLink: true,
          message: isDirectory ? '下载位置已有同名文件夹' : '下载位置已有同名文件',
          detail: path,
          checkboxLabel: '应用到本次所有冲突',
        });
        return {
          action: response === 1 ? 'rename' : response === 2 && !isDirectory ? 'overwrite' : 'skip',
          applyToAll: checkboxChecked,
        };
      }),
    async releaseDirectory(files, _event, token) {
      files.releaseDirectory(token);
    },
    write: (files, _event, id, position, bytes) => files.write(id, position, bytes),
    reset: (files, _event, id) => files.reset(id),
    commit: (files, _event, id, total) => files.commit(id, total),
    abort: (files, _event, id) => files.abort(id),
    async forget(files, _event, ids) {
      if (!Array.isArray(ids)) throw new Error('下载记录无效');
      files.forget(ids);
    },
    async open(files, event, id, action) {
      const path = await files.resolve(id);
      if (action === 'reveal') return shell.showItemInFolder(path);
      if (action !== 'open') throw new Error('不支持的文件操作');
      if (executable.test(path)) {
        const owner = BrowserWindow.fromWebContents(event.sender);
        if (!owner) return;
        const { response } = await dialog.showMessageBox(owner, {
          type: 'warning', buttons: ['取消', '打开'], defaultId: 0, cancelId: 0,
          message: '打开此文件可能会运行程序，请确认来源可信。',
          detail: basename(path),
        });
        if (response !== 1 || session !== files) return;
        await files.resolve(id);
      }
      const error = await shell.openPath(path);
      if (error) throw new Error('无法打开文件，请检查系统默认应用或打开所在文件夹');
    },
  };

  for (const [name, handle] of Object.entries(handlers)) {
    ipcMain.handle('downloads:' + name, async (event, ...args: unknown[]) => {
      const files = getSession(event);
      try {
        return await Reflect.apply(handle, undefined, [files, event, ...args]);
      } catch (error) {
        // Native filesystem errors may contain the full local path.
        const code = (error as NodeJS.ErrnoException)?.code;
        if (!code) throw error;
        if (code === 'ENOSPC') throw new Error('本地磁盘空间不足');
        throw new Error('无法访问本地文件，请检查保存位置及权限');
      }
    });
  }
}
