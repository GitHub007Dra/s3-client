import { app, BrowserWindow, ipcMain, Menu, safeStorage, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerS3 } from './s3Ipc';
import { registerDownloads } from './downloadIpc';
import { CredentialVault, verifySender } from './credentials';

let mainWindow: BrowserWindow | null = null;
const displayName = 'S3client';
const iconPath = join(__dirname, '..', '..', 'build', 'icon.png');
const devServer = !app.isPackaged && process.env.VITE_DEV_SERVER_URL;
const entryURL = devServer
  ? 'http://localhost:5173/'
  : pathToFileURL(join(__dirname, '..', 'renderer', 'index.html')).href;

function assertTrustedSender(event: IpcMainInvokeEvent) {
  verifySender(event, mainWindow?.webContents, entryURL);
}

function registerCredentials() {
  const filename = devServer ? 'connections.dev.enc' : 'connections.enc';
  const vault = new CredentialVault(join(app.getPath('userData'), filename), safeStorage);
  ipcMain.handle('credentials:load', event => {
    assertTrustedSender(event);
    try {
      return vault.load();
    } catch {
      // 不将包含本地路径或配置片段的错误传递给渲染进程。
      throw new Error('Unable to load encrypted connections');
    }
  });
  ipcMain.handle('credentials:save', (event, data: string) => {
    assertTrustedSender(event);
    try {
      vault.save(data);
    } catch {
      throw new Error('Unable to save encrypted connections');
    }
  });
}

function configureAppName() {
  // Keep app.name stable for the existing userData directory and safeStorage.
  app.setAboutPanelOptions({ applicationName: displayName });
  if (process.platform !== 'darwin') return;

  const [appMenu, ...others] = Menu.getApplicationMenu()?.items ?? [];
  if (appMenu?.role?.toLowerCase() !== 'appmenu' || !appMenu.submenu) return;
  const submenu = appMenu.submenu.items.map(item => item.label.includes(app.name)
    ? { role: item.role, label: item.label.replace(app.name, displayName) }
    : item);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu', label: displayName, submenu: Menu.buildFromTemplate(submenu) },
    ...others,
  ]));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: displayName,
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    useContentSize: true,
    icon: iconPath,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (target !== entryURL) event.preventDefault();
  });
  void mainWindow.loadURL(entryURL);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  configureAppName();
  if (process.platform === 'darwin') app.dock?.setIcon(iconPath);
  registerCredentials();
  registerS3(assertTrustedSender);
  registerDownloads(assertTrustedSender);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
