import type { ConnectionConfig, ConnectionItem } from './types';

export interface CredentialBridge {
  load(): Promise<string | null>;
  save(data: string): Promise<void>;
}

declare global {
  interface Window {
    credentialsStore?: CredentialBridge;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid connection record');
  }
  return value as Record<string, unknown>;
}

function required(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Invalid connection field');
  return value;
}

function date(value: unknown): Date {
  const time = value == null ? new Date() : new Date(typeof value === 'number' ? value : String(value));
  if (!Number.isFinite(time.getTime())) throw new Error('Invalid connection date');
  return time;
}

function connection(value: unknown): ConnectionConfig {
  const config = record(value);
  const token = config.sessionToken ?? config.session_token;
  return {
    id: required(config.id),
    name: required(config.name),
    endpoint: required(config.endpoint),
    region: required(config.region || 'us-east-1'),
    accessKeyId: required(config.accessKeyId || config.access_key),
    secretAccessKey: required(config.secretAccessKey || config.secret_key),
    sessionToken: token ? required(token) : undefined,
    isDefault: config.isDefault === true,
    createdAt: date(config.createdAt),
    updatedAt: date(config.updatedAt),
  };
}

// 兼容早期扁平配置和包含目录的连接树。任一项异常时保留整个原始副本。
export function parseConnections(data: string): ConnectionItem[] {
  const entries: unknown = JSON.parse(data);
  if (!Array.isArray(entries)) throw new Error('Invalid connections');
  return entries.map((value: unknown) => {
    const entry = record(value);
    const type = entry.type === undefined ? 'connection' : entry.type;
    if (type !== 'folder' && type !== 'connection') throw new Error('Unknown connection type');
    return {
      id: required(entry.id),
      name: required(entry.name),
      type,
      parentId: entry.parentId ? required(entry.parentId) : null,
      createdAt: date(entry.createdAt),
      updatedAt: date(entry.updatedAt),
      connection: type === 'connection' ? connection(entry.type ? entry.connection : entry) : undefined,
    };
  });
}
