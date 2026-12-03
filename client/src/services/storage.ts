/**
 * IndexedDB storage for offline chunk caching and transfer resumption
 */

import { SharedFileItem } from '../types';

const DB_NAME = 'FileUp_P2P_Storage';
const DB_VERSION = 2;
const CHUNK_STORE = 'chunks';
const META_STORE = 'transfers';
const LIBRARY_STORE = 'library';

/** What is persisted per library entry: metadata plus the file itself. */
interface LibraryRecord extends Omit<SharedFileItem, 'fileObj'> {
  blob: Blob;
}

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
        if (!db.objectStoreNames.contains(LIBRARY_STORE)) {
          db.createObjectStore(LIBRARY_STORE, { keyPath: 'id' });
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

  /* ---------------- Library (My Drive) ---------------- */

  private libraryRequest<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return this.initPromise.then(
      (db) =>
        new Promise<T>((resolve, reject) => {
          const tx = db.transaction(LIBRARY_STORE, mode);
          const req = run(tx.objectStore(LIBRARY_STORE));
          let result: T;
          req.onsuccess = () => {
            result = req.result;
          };
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('Storage transaction aborted'));
        })
    );
  }

  async loadLibrary(): Promise<SharedFileItem[]> {
    const records = await this.libraryRequest<LibraryRecord[]>('readonly', (s) => s.getAll());
    return records
      .map(({ blob, ...meta }) => ({
        ...meta,
        fileObj: new File([blob], meta.name, { type: meta.type })
      }))
      .sort((a, b) => b.addedAt - a.addedAt);
  }

  /** Saves the entry and its file content. Throws if storage is full. */
  async saveLibraryItem(item: SharedFileItem): Promise<void> {
    if (!item.fileObj) return;
    const { fileObj, ...meta } = item;
    await this.libraryRequest('readwrite', (s) => s.put({ ...meta, blob: fileObj } as LibraryRecord));
  }

  /** Updates metadata only (star, trash, checksum) without rewriting the file. */
  async updateLibraryItem(id: string, patch: Partial<Omit<SharedFileItem, 'id' | 'fileObj'>>): Promise<void> {
    const db = await this.initPromise;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LIBRARY_STORE, 'readwrite');
      const store = tx.objectStore(LIBRARY_STORE);
      const req = store.get(id);
      req.onsuccess = () => {
        if (req.result) store.put({ ...req.result, ...patch });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async deleteLibraryItem(id: string): Promise<void> {
    await this.libraryRequest('readwrite', (s) => s.delete(id));
  }

  /** Asks the browser not to evict our data under storage pressure. */
  async requestPersistence(): Promise<boolean> {
    try {
      return (await navigator.storage?.persist?.()) ?? false;
    } catch {
      return false;
    }
  }

  async estimateUsage(): Promise<{ usage: number; quota: number } | null> {
    try {
      const est = await navigator.storage?.estimate?.();
      return est ? { usage: est.usage ?? 0, quota: est.quota ?? 0 } : null;
    } catch {
      return null;
    }
  }
}

export const storageService = new StorageService();
