// 极简 IndexedDB 封装：批次、资产、照片、元数据分别存储，刷新/重开不丢数据
export interface Batch {
  id: string;
  name: string;
  headers: string[];
  createdAt: number;
}

export interface Asset {
  id: string;
  batchId: string;
  barcode: string;
  name: string;
  serial: string;
  /** 导入时除条码/名称/序列号/图片外的全部原始列，按表头名保存 */
  extra: Record<string, string>;
  photoName: string; // 照片文件名（无照片为空）
  photographedAt: number | null; // 拍照时间戳
  note: string;
}

const DB_NAME = 'dayu-tiankong';
const DB_VERSION = 1;

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('batches')) db.createObjectStore('batches', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('assets')) {
        const s = db.createObjectStore('assets', { keyPath: 'id' });
        s.createIndex('batchId', 'batchId', { unique: false });
      }
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'assetId' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    t.oncomplete = () => db.close();
  });
}

export const db = {
  async putBatch(b: Batch) { return tx('batches', 'readwrite', s => s.put(b)); },
  async getBatches(): Promise<Batch[]> { return tx('batches', 'readonly', s => s.getAll() as IDBRequest<Batch[]>); },
  async deleteBatch(id: string) { return tx('batches', 'readwrite', s => s.delete(id)); },

  async putAsset(a: Asset) { return tx('assets', 'readwrite', s => s.put(a)); },
  async getAssets(batchId: string): Promise<Asset[]> {
    const dbi = await openDB();
    return new Promise((resolve, reject) => {
      const t = dbi.transaction('assets', 'readonly');
      const req = t.objectStore('assets').index('batchId').getAll(batchId);
      req.onsuccess = () => resolve(req.result as Asset[]);
      req.onerror = () => reject(req.error);
      t.oncomplete = () => dbi.close();
    });
  },
  async deleteAsset(id: string) { return tx('assets', 'readwrite', s => s.delete(id)); },

  async putPhoto(assetId: string, blob: Blob) { return tx('photos', 'readwrite', s => s.put({ assetId, blob })); },
  async getPhoto(assetId: string): Promise<Blob | null> {
    const r = await tx('photos', 'readonly', s => s.get(assetId) as IDBRequest<{ assetId: string; blob: Blob } | undefined>);
    return r ? r.blob : null;
  },
  async deletePhoto(assetId: string) { return tx('photos', 'readwrite', s => s.delete(assetId)); },

  async setMeta(key: string, value: string) { return tx('meta', 'readwrite', s => s.put({ key, value })); },
  async getMeta(key: string): Promise<string | null> {
    const r = await tx('meta', 'readonly', s => s.get(key) as IDBRequest<{ key: string; value: string } | undefined>);
    return r ? r.value : null;
  },
};

export function uid(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

/** 条码宽容匹配：忽略大小写、空格、连字符 */
export function normalizeCode(s: string): string {
  return (s || '').toUpperCase().replace(/[\s\-]/g, '');
}
