import { store } from '../store';
import { addTransferTask } from '../store/slices/transfersSlice';
import { StorageService } from './storageService';
import { s3 } from './s3Bridge';

// Register clients locally before enabling resume. No network request or file
// picker is triggered until the user explicitly continues a task.
export async function restoreTransfers() {
  const tasks = StorageService.loadTransfers();
  const needed = new Set(tasks.map(task => task.connectionId));
  const ready = new Set<string>();
  await Promise.all(store.getState().connections.items.map(async ({ connection }) => {
    if (!connection || !needed.has(connection.id)) return;
    try {
      await s3.connect(connection);
      ready.add(connection.id);
    } catch {
      // Keep the task visible even if its saved connection is unavailable.
    }
  }));
  for (const task of tasks) {
    store.dispatch(addTransferTask(ready.has(task.connectionId) ? task : {
      ...task, status: 'failed', speed: 0, error: '原连接不可用，请检查连接配置',
    }));
  }
}
