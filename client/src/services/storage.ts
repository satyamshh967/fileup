/**
 * IndexedDB storage for offline chunk caching and transfer resumption
 */

const DB_NAME = 'FileUp_P2P_Storage';
const DB_VERSION = 1;
const CHUNK_STORE = 'chunks';
const META_STORE = 'transfers';

class StorageService {
  private db: IDBDatabase | null = null;
  private initPromise: Promise<IDBDatabase>;

  constructor() {
    this.initPromise = this.initDB();
  }

  private initDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (typeof window === 'undefined' || !window.indexedDB) {
        return reject(new Error('IndexedDB not supported in this environment'));
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event: any) => {
        const db = event.target.result as IDBDatabase;
        if (!db.objectStoreNames.contains(CHUNK_STORE)) {
          const chunkStore = db.createObjectStore(CHUNK_STORE, { keyPath: ['transferId', 'index'] });
          chunkStore.createIndex('by_transfer', 'transferId', { unique: false });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: 'id' });
        }
      };

      request.onsuccess = (event: any) => {
        this.db = event.target.result;
        resolve(this.db!);
      };

      request.onerror = (event: any) => {
        console.error('[IndexedDB] Init error:', event.target.error);
        reject(event.target.error);
      };
    });
  }

  async saveChunk(transferId: string, index: number, data: ArrayBuffer): Promise<void> {
    const db = await this.initPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHUNK_STORE, 'readwrite');
      const store = tx.objectStore(CHUNK_STORE);
      const req = store.put({ transferId, index, data, timestamp: Date.now() });

      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async getChunk(transferId: string, index: number): Promise<ArrayBuffer | null> {
    const db = await this.initPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHUNK_STORE, 'readonly');
      const store = tx.objectStore(CHUNK_STORE);
      const req = store.get([transferId, index]);

      req.onsuccess = () => {
        resolve(req.result ? req.result.data : null);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async getReceivedChunkIndices(transferId: string): Promise<number[]> {
    const db = await this.initPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHUNK_STORE, 'readonly');
      const store = tx.objectStore(CHUNK_STORE);
      const index = store.index('by_transfer');
      const req = index.getAllKeys(IDBKeyRange.only(transferId));

      req.onsuccess = () => {
        const keys = req.result as any[];
        // keys are arrays [transferId, index]
        const indices = keys.map((k) => k[1]);
        resolve(indices.sort((a, b) => a - b));
      };
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * Rebuilds the file from its chunks in order, feeding each chunk to `onChunk`
   * (used for incremental hashing). Each chunk becomes its own Blob part so the
   * browser can page large files to disk instead of holding one huge buffer.
   */
  async assembleFile(
    transferId: string,
    totalChunks: number,
    mimeType: string,
    onChunk?: (data: Uint8Array) => void
  ): Promise<Blob> {
    const parts: Blob[] = [];
    for (let i = 0; i < totalChunks; i++) {
      const data = await this.getChunk(transferId, i);
      if (!data) throw new Error(`Missing chunk ${i} during file assembly`);
      onChunk?.(new Uint8Array(data));
      parts.push(new Blob([data]));
    }
    return new Blob(parts, { type: mimeType });
  }

  /** Deletes chunks of transfers that were abandoned (no write for `maxAgeMs`). */
  async clearStaleChunks(maxAgeMs: number): Promise<number> {
    const db = await this.initPromise;
    const cutoff = Date.now() - maxAgeMs;
    return new Promise((resolve, reject) => {
      let removed = 0;
      const tx = db.transaction(CHUNK_STORE, 'readwrite');
      const req = tx.objectStore(CHUNK_STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if ((cursor.value.timestamp ?? 0) < cutoff) {
          cursor.delete();
          removed++;
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearTransferChunks(transferId: string): Promise<void> {
    const db = await this.initPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHUNK_STORE, 'readwrite');
      const store = tx.objectStore(CHUNK_STORE);
      const index = store.index('by_transfer');
      const req = index.openCursor(IDBKeyRange.only(transferId));

      req.onsuccess = (e: any) => {
        const cursor = e.target.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
      // Resolve on commit, not on the last cursor step, so the deletes are durable.
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

export const storageService = new StorageService();
