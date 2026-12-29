import type { BucketClient } from '../../../shared/s3Api';
import type { ConnectionConfig } from '../../../shared/types';

export class BucketsService {
  private client: BucketClient;

  constructor(client: BucketClient) {
    this.client = client;
  }

  // Testing an edit must not replace or disconnect a live client with the same id.
  async probe(config: ConnectionConfig) {
    const id = crypto.randomUUID();
    try {
      await this.client.connect({ ...config, id });
      return await this.client.listBuckets(id);
    } finally {
      await this.client.disconnect(id);
    }
  }

  async testConnection(config: ConnectionConfig): Promise<boolean> {
    try {
      await this.probe(config);
      return true;
    } catch {
      return false;
    }
  }

  connect(config: ConnectionConfig) {
    return this.client.connect(config);
  }

  disconnect(connectionId: string): void {
    void this.client.disconnect(connectionId).catch(() => console.warn('无法释放连接'));
  }

  listBuckets(connectionId: string) {
    return this.client.listBuckets(connectionId);
  }
}
