export type LocalHead = {
  recordId: string;
  revisionId: string;
  objectId: string;
  objectIds: string[];
  parentRevisionId: string | null;
  deleted: boolean;
  pending: boolean;
  createdAt: number;
};
export type StoredObject = { id: string; bytes: Uint8Array; uploaded: boolean };
const STORES = ['meta', 'objects', 'heads', 'revisions'] as const;
type StoreName = (typeof STORES)[number];
export function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
export function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? new Error('다른 탭과 저장이 충돌했습니다.'));
    // A request-level failure (e.g. QuotaExceededError) is on the request,
    // while tx.error may still be null when onerror fires.
    tx.onerror = (event) =>
      reject(
        (event.target as IDBRequest | null)?.error ??
          tx.error ??
          new Error('기기 저장 실패'),
      );
  });
}
export class VaultDB {
  private constructor(public readonly db: IDBDatabase) {}
  static async open(userId: string): Promise<VaultDB> {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(userId))
      throw new Error('사용자 식별자가 올바르지 않습니다.');
    const request = indexedDB.open('tbm-encrypted-v1-' + userId, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('meta', { keyPath: 'key' });
      db.createObjectStore('objects', { keyPath: 'id' });
      db.createObjectStore('heads', { keyPath: 'recordId' });
      db.createObjectStore('revisions', { keyPath: 'revisionId' });
    };
    const db = await requestValue(request);
    db.onversionchange = () => db.close();
    return new VaultDB(db);
  }
  async get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
    return requestValue(this.db.transaction(store).objectStore(store).get(key));
  }
  async all<T>(store: StoreName): Promise<T[]> {
    return requestValue(this.db.transaction(store).objectStore(store).getAll());
  }
  async put(store: StoreName, value: unknown): Promise<void> {
    const tx = this.db.transaction(store, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(store).put(value);
    await done;
  }
  async meta<T>(key: string): Promise<T | undefined> {
    return (await this.get<{ value: T }>('meta', key))?.value;
  }
  async setMeta(key: string, value: unknown): Promise<void> {
    await this.put('meta', { key, value });
  }
  async setMetas(values: Record<string, unknown>): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    const done = transactionDone(tx);
    for (const [key, value] of Object.entries(values))
      tx.objectStore('meta').put({ key, value });
    await done;
  }
  async commit(
    head: LocalHead,
    objects: StoredObject[],
    expected: string | null,
  ): Promise<void> {
    const tx = this.db.transaction(
      ['heads', 'revisions', 'objects'],
      'readwrite',
    );
    const done = transactionDone(tx);
    const request = tx.objectStore('heads').get(head.recordId);
    request.onsuccess = () => {
      const actual = request.result as LocalHead | undefined;
      if ((actual?.revisionId ?? null) !== expected) {
        tx.abort();
        return;
      }
      for (const object of objects) tx.objectStore('objects').put(object);
      tx.objectStore('revisions').put(head);
      tx.objectStore('heads').put(head);
    };
    await done;
  }
  close(): void {
    this.db.close();
  }
}
