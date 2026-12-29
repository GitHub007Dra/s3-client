// Absolute local paths never cross the bridge. A batch only gets an opaque directory token.
export interface DownloadBridge {
  begin(id: string, suggestedName: string): Promise<string | null>;
  chooseDirectory(): Promise<string | null>;
  ensureDirectory(token: string, relativePath: string): Promise<void>;
  beginInDirectory(id: string, token: string, relativePath: string): Promise<string | null>;
  releaseDirectory(token: string): Promise<void>;
  write(id: string, position: number, bytes: Uint8Array): Promise<void>;
  reset(id: string): Promise<void>;
  commit(id: string, total: number): Promise<void>;
  abort(id: string): Promise<void>;
  open(id: string, action: 'open' | 'reveal'): Promise<void>;
  forget(ids: string[]): Promise<void>;
}

declare global {
  interface Window {
    downloads: DownloadBridge;
  }
}
