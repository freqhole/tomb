function openAtCurrentVersion(databaseName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(databaseName);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openWithStoreCreated(
  databaseName: string,
  version: number,
  storeName: string,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(databaseName, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function openOrCreateDatabase(
  databaseName: string,
  storeName: string,
): Promise<IDBDatabase> {
  const db = await openAtCurrentVersion(databaseName);
  if (db.objectStoreNames.contains(storeName)) return db;
  const nextVersion = db.version + 1;
  db.close();
  return openWithStoreCreated(databaseName, nextVersion, storeName);
}
