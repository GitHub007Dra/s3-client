import { parseConnections, type CredentialBridge } from '../../shared/credentials';
import type { ConnectionItem } from '../../shared/types';
import type { ThemeMode } from '../store/slices/themeSlice';
import type { TransferTask } from '../store/slices/transfersSlice';

const STORAGE_KEY = 's3-client-connections';
const THEME_KEY = 's3-client-theme';
const TRANSFERS_KEY = 's3-client-transfers';

interface ConnectionSession {
  items: ConnectionItem[];
  warning?: string;
  save?: (items: ConnectionItem[]) => Promise<void>;
}

const SESSION_ONLY = '系统安全存储不可用或无法读取，连接更改仅在本次会话中有效。';

export class StorageService {
  static async openConnections(bridge?: CredentialBridge): Promise<ConnectionSession> {
    let saved: string | null = null;
    let legacy: string | null = null;
    let items: ConnectionItem[] = [];
    let warning: string | undefined;
    try {
      legacy = localStorage.getItem(STORAGE_KEY);
    } catch {
      warning = '无法检查旧版明文连接，请检查本地存储权限。';
    }
    try {
      if (bridge) saved = await bridge.load();
      if (saved !== null) {
        items = parseConnections(saved);
      } else if (legacy !== null) {
        items = parseConnections(legacy);
        if (bridge) {
          // 加密保存完整原文，读回验证后才能清除旧版明文。
          await bridge.save(legacy);
          saved = await bridge.load();
          if (saved !== legacy) throw new Error('Migration verification failed');
        }
      }
    } catch {
      // 无法读取现有密文时禁止覆盖。保留旧版数据供解锁后再次迁移。
      if (legacy !== null) {
        try {
          items = parseConnections(legacy);
        } catch {
          return { items: [], warning: '旧版连接数据异常，原始数据已保留。连接更改仅在本次会话中有效。' };
        }
      }
      return { items, warning: SESSION_ONLY + (legacy !== null ? '旧版明文仍在本机，请检查系统密钥服务并重启。' : '') };
    }
    if (!bridge) {
      return { items, warning: SESSION_ONLY + (legacy !== null ? '旧版明文仍在本机，请使用桌面客户端迁移。' : '') };
    }

    if (legacy !== null) {
      try {
        if (saved === legacy && localStorage.getItem(STORAGE_KEY) === legacy) {
          localStorage.removeItem(STORAGE_KEY);
        } else {
          warning = '检测到内容不同的旧版明文，已保留原始数据。当前使用加密连接。';
        }
      } catch {
        warning = '连接已加密，但无法清除旧版明文，请检查本地存储权限。';
      }
    }
    return { items, warning, save: next => bridge.save(JSON.stringify(next)) };
  }

  // 主题相关方法
  static saveTheme(theme: ThemeMode): void {
    try {
      // 主题设置使用 localStorage（不需要加密，用户体验优先）
      localStorage.setItem(THEME_KEY, theme);
    } catch (error) {
      console.error('Failed to save theme:', error);
    }
  }

  static loadTheme(): ThemeMode {
    try {
      // 主题设置使用 localStorage
      const theme = localStorage.getItem(THEME_KEY);
      return (theme as ThemeMode) || 'light';
    } catch (error) {
      console.error('Failed to load theme:', error);
      return 'light';
    }
  }

  // 传输任务持久化方法
  static saveTransfers(tasks: Record<string, TransferTask>): void {
    try {
      // 只保存可以恢复的任务（暂停或失败的）
      const resumableTasks: Record<string, TransferTask> = {};
      
      Object.values(tasks).forEach(task => {
        // 只保存支持断点续传且状态为暂停或失败的任务
        if (task.resumable && (task.status === 'paused' || task.status === 'failed')) {
          // 创建可序列化的任务副本
          resumableTasks[task.id] = {
            ...task,
            // 不保存 File 对象，因为它无法序列化
            file: undefined,
            createdAt: new Date(task.createdAt),
            updatedAt: new Date(task.updatedAt),
          };
        }
      });

      // 传输任务信息可以保存在 localStorage（不包含敏感凭证）
      localStorage.setItem(TRANSFERS_KEY, JSON.stringify(resumableTasks));
    } catch (error) {
      console.error('Failed to save transfers:', error);
    }
  }

  static loadTransfers(): TransferTask[] {
    try {
      // 传输任务信息从 localStorage 读取
      const data = localStorage.getItem(TRANSFERS_KEY);
      if (!data) return [];
      
      const tasks: Record<string, TransferTask> = JSON.parse(data);
      const result: TransferTask[] = [];
      
      Object.values(tasks).forEach(task => {
        result.push({
          ...task,
          createdAt: new Date(task.createdAt),
          updatedAt: new Date(task.updatedAt),
        });
      });
      
      return result;
    } catch (error) {
      console.error('Failed to load transfers:', error);
      return [];
    }
  }

  static clearTransfers(): void {
    try {
      // 传输任务信息从 localStorage 清除
      localStorage.removeItem(TRANSFERS_KEY);
    } catch (error) {
      console.error('Failed to clear transfers:', error);
    }
  }

  // 保存单个传输任务
  static saveTransferTask(task: TransferTask): void {
    try {
      // 传输任务信息从 localStorage 读取
      const existingData = localStorage.getItem(TRANSFERS_KEY);
      const tasks: Record<string, TransferTask> = existingData ? JSON.parse(existingData) : {};
      
      // 只有可恢复的任务才保存
      if (task.resumable && (task.status === 'paused' || task.status === 'failed')) {
        tasks[task.id] = {
          ...task,
          file: undefined,
          createdAt: new Date(task.createdAt),
          updatedAt: new Date(task.updatedAt),
        };
        localStorage.setItem(TRANSFERS_KEY, JSON.stringify(tasks));
      }
    } catch (error) {
      console.error('Failed to save transfer task:', error);
    }
  }

  // 删除单个传输任务
  static removeTransferTask(taskId: string): void {
    try {
      // 传输任务信息从 localStorage 读取
      const existingData = localStorage.getItem(TRANSFERS_KEY);
      if (!existingData) return;
      
      const tasks: Record<string, TransferTask> = JSON.parse(existingData);
      delete tasks[taskId];
      localStorage.setItem(TRANSFERS_KEY, JSON.stringify(tasks));
    } catch (error) {
      console.error('Failed to remove transfer task:', error);
    }
  }
}
