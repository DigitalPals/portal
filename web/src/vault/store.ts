import type { PasskeyKey } from "./passkey";

// Keeps the key of the passkey that signed in, so that a reload opens the vault
// without another question. It opens nothing without the sealed secret, which the
// server only gives to who is signed in. It goes when the page sees that nobody is.

export interface StoredKey extends PasskeyKey { user: string }

const open = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open("portal-vault", 2);
  request.onupgradeneeded = () => {
    const db = request.result;
    for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
    db.createObjectStore("keys", { keyPath: "user" });
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction("keys", mode);
      const request = action(transaction.objectStore("keys"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error ?? request.error);
    });
  } finally {
    db.close();
  }
}

export const loadKey = (user: string): Promise<StoredKey | undefined> => run("readonly", (store) => store.get(user));
export const saveKey = (key: StoredKey): Promise<unknown> => run("readwrite", (store) => store.put(key));
export const clearKeys = (): Promise<unknown> => run("readwrite", (store) => store.clear());
