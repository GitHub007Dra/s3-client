import type { ConnectionConfig, S3Bucket } from '../../shared/types';
import type { AppDispatch, RootState } from '../store';
import { deleteItem, setCurrentConnection, setError, setLoading } from '../store/slices/connectionsSlice';
import { resetFiles, setBuckets } from '../store/slices/filesSlice';
import { s3 } from './s3Bridge';

// The store is shared by the sidebar and the modal. Even A → B → A must not
// allow the first A's delayed response to replace a newer result.
let revision = 0;

export function selectConnection(config: ConnectionConfig, verifiedBuckets?: S3Bucket[]) {
  return async (dispatch: AppDispatch, getState: () => RootState) => {
    const request = ++revision;
    const current = () => revision === request && getState().connections.currentConnectionId === config.id;
    dispatch(setCurrentConnection(config.id));
    dispatch(resetFiles());
    dispatch(setLoading(true));
    dispatch(setError(null));
    try {
      if (!verifiedBuckets) await s3.connect(config);
      if (!current()) return;
      const buckets = verifiedBuckets ?? await s3.listBuckets(config.id);
      if (!current()) return;
      dispatch(setBuckets(buckets.map(bucket => ({
        ...bucket, id: config.id + ':' + bucket.name,
      }))));
    } catch (error) {
      if (current()) dispatch(setError('连接失败，请点击连接重试。' + (error instanceof Error ? error.message : '')));
    } finally {
      if (current()) dispatch(setLoading(false));
    }
  };
}

export function removeConnectionItem(id: string) {
  return (dispatch: AppDispatch, getState: () => RootState) => {
    const before = getState().connections;
    dispatch(deleteItem(id));
    const after = getState().connections;
    if (before.currentConnectionId && !after.currentConnectionId) {
      revision++;
      dispatch(resetFiles());
      dispatch(setLoading(false));
      dispatch(setError(null));
    }
    const kept = new Set(after.items.map(item => item.id));
    for (const item of before.items) {
      if (item.connection && !kept.has(item.id)) {
        void s3.disconnect(item.id).catch(() => console.warn('无法释放已移除的连接'));
      }
    }
  };
}
