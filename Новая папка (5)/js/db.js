/**
 * Хранилище студентов в IndexedDB (данные остаются только в браузере).
 * Запись: { id, name, descriptors: Float32Array[], photo: dataURL, createdAt }
 */
const DB = (() => {
  'use strict';

  const DB_NAME = 'faceid-group';
  const DB_VERSION = 1;
  const STORE = 'students';
  let dbPromise = null;

  function open() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) {
          reject(new Error('IndexedDB не поддерживается браузером'));
          return;
        }
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            db.createObjectStore(STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('База данных заблокирована другой вкладкой'));
      });
      // если открыть не удалось — разрешаем повторную попытку
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }

  /** Выполняет операцию в транзакции и возвращает результат запроса после её завершения */
  async function run(mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request ? request.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Транзакция прервана'));
    });
  }

  return {
    getAll: () => run('readonly', (s) => s.getAll()),
    put: (student) => run('readwrite', (s) => s.put(student)),
    remove: (id) => run('readwrite', (s) => s.delete(id)),
    clear: () => run('readwrite', (s) => s.clear()),
    async putMany(list) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        list.forEach((item) => store.put(item));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Транзакция прервана'));
      });
    },
  };
})();
