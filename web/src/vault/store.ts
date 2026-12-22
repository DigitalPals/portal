import type { StoredKey } from "./wrap";

// The only thing this browser keeps about the vault: its own key pair and the id
// of the access request that belongs to it. One record per Portal account.

export interface Device {
  user: string;
  enrollment?: string;
  key: StoredKey;
  /** As this browser made it. The Hub's copy could have been swapped. */
  publicKey: string;
  /** The approval (encrypted) that was seen to open the vault, so later visits need not try it again. */
  proven?: string;
}

const open = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open("portal-vault", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("devices", { keyPath: "user" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction("devices", mode);
      const request = action(transaction.objectStore("devices"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error ?? request.error);
    });
  } finally {
    db.close();
  }
}

export const loadDevice = (user: string): Promise<Device | undefined> => run("readonly", (store) => store.get(user));
export const saveDevice = (device: Device): Promise<unknown> => run("readwrite", (store) => store.put(device));
export const removeDevice = (user: string): Promise<unknown> => run("readwrite", (store) => store.delete(user));
