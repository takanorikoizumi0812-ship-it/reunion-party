// IndexedDB 永続化レイヤー（reunion74_checkin_v1）
// 保存成功（tx.oncomplete）まで絶対に完了を返さない厳格設計

const DB_NAME = 'reunion74_checkin_v1';
const DB_VERSION = 1;
const STORE_KV = 'kv';
const STORE_EVENTS = 'events';

let dbPromise = null;
let simulateWriteFailure = false;

export function setSimulateWriteFailure(enabled) {
  simulateWriteFailure = Boolean(enabled);
}

export function isSimulatingWriteFailure() {
  return simulateWriteFailure;
}

function makeUid(ev) {
  return `${ev.rosterVersion}:${ev.deviceId}:${ev.opSeq}`;
}

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('このブラウザは IndexedDB をサポートしていません。'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_EVENTS)) {
        const store = db.createObjectStore(STORE_EVENTS, { keyPath: 'uid' });
        store.createIndex('by_roster', 'rosterVersion', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('IndexedDB を開けませんでした。'));
    };
  });
  return dbPromise;
}

export async function verifyStorageWritable() {
  if (simulateWriteFailure) {
    return { ok: false, message: 'テスト設定により保存失敗をシミュレート中です' };
  }
  try {
    const db = await openDb();
    const sentinel = {
      key: '__healthcheck__',
      value: { ts: Date.now() },
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).put(sentinel);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('書き込みエラー'));
      tx.onabort = () => reject(tx.error ?? new Error('書き込み中断'));
    });
    const readBack = await kvGet('__healthcheck__');
    if (!readBack || readBack.ts !== sentinel.value.ts) {
      return { ok: false, message: '保存データの読み戻し確認に失敗しました' };
    }
    // 可能であれば永続ストレージ保護を要求（失敗しても動作継続）
    let persisted = false;
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        persisted = await navigator.storage.persist();
      }
    } catch {
      persisted = false;
    }
    return {
      ok: true,
      persisted,
      message: persisted ? '保存OK（永続保護ON）' : '保存OK（通常IndexedDB）',
    };
  } catch (err) {
    return {
      ok: false,
      message: `端末保存不可: ${err?.message ?? String(err)}`,
    };
  }
}

export async function kvGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_KV, 'readonly');
    const req = tx.objectStore(STORE_KV).get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : null);
    req.onerror = () => reject(req.error ?? new Error(`kvGet failed: ${key}`));
  });
}

export async function kvSet(key, value) {
  if (simulateWriteFailure) {
    throw new Error('保存失敗シミュレート中（書き込みをブロックしました）');
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_KV, 'readwrite');
    tx.objectStore(STORE_KV).put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error(`kvSet failed: ${key}`));
    tx.onabort = () => reject(tx.error ?? new Error(`kvSet aborted: ${key}`));
  });
}

export async function loadRoster() {
  return kvGet('roster');
}

export async function saveRoster(roster) {
  return kvSet('roster', roster);
}

export async function loadConfig() {
  return kvGet('config');
}

export async function saveConfig(config) {
  return kvSet('config', config);
}

/**
 * ローカル操作イベントを原子的トランザクションで追記する。
 * tx.oncomplete 発火後にのみイベントを返す。
 */
export async function appendLocalEvent(eventInput) {
  if (simulateWriteFailure) {
    throw new Error('保存失敗シミュレート中：端末内保存に失敗しました。紙控えへ切り替えてください。');
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_KV, STORE_EVENTS], 'readwrite');
    const kvStore = tx.objectStore(STORE_KV);
    const evStore = tx.objectStore(STORE_EVENTS);

    let savedEvent = null;
    const seqReq = kvStore.get('opSeq');
    seqReq.onsuccess = () => {
      const current = Number(seqReq.result?.value ?? 0);
      const nextSeq = current + 1;
      kvStore.put({ key: 'opSeq', value: nextSeq });

      savedEvent = {
        rosterVersion: eventInput.rosterVersion,
        checkinId: eventInput.checkinId,
        deviceId: eventInput.deviceId,
        opSeq: nextSeq,
        opType: eventInput.opType,
        mode: eventInput.mode,
        clientTimeJst: eventInput.clientTimeJst,
        operatorName: eventInput.operatorName,
        note: eventInput.note ?? '',
        synced: false,
        source: 'local',
      };
      const record = { ...savedEvent, uid: makeUid(savedEvent) };
      evStore.put(record);
    };
    seqReq.onerror = () => {
      tx.abort();
    };

    tx.oncomplete = () => resolve(savedEvent);
    tx.onerror = () => reject(tx.error ?? new Error('イベントの端末内保存に失敗しました。'));
    tx.onabort = () => reject(tx.error ?? new Error('イベントの保存トランザクションが中断されました。'));
  });
}

/**
 * リモート（Supabase）から取得したイベントを冪等にローカルミラーへ統合する。
 */
export async function mergeRemoteEvents(remoteEvents) {
  if (!remoteEvents || remoteEvents.length === 0) return 0;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_EVENTS, 'readwrite');
    const store = tx.objectStore(STORE_EVENTS);
    let inserted = 0;

    for (const r of remoteEvents) {
      const ev = {
        rosterVersion: r.roster_version ?? r.rosterVersion,
        checkinId: r.checkin_id ?? r.checkinId,
        deviceId: r.device_id ?? r.deviceId,
        opSeq: Number(r.op_seq ?? r.opSeq),
        opType: r.op_type ?? r.opType,
        mode: r.mode,
        clientTimeJst: r.client_time_jst ?? r.clientTimeJst,
        operatorName: r.operator_name ?? r.operatorName,
        note: r.note ?? '',
        remoteId: r.id ?? r.remoteId ?? null,
        synced: true,
        source: 'remote',
      };
      const uid = makeUid(ev);
      const getReq = store.get(uid);
      getReq.onsuccess = () => {
        if (!getReq.result) {
          store.put({ ...ev, uid });
          inserted++;
        } else if (!getReq.result.synced) {
          store.put({ ...getReq.result, synced: true, remoteId: ev.remoteId });
        }
      };
    }

    tx.oncomplete = () => resolve(inserted);
    tx.onerror = () => reject(tx.error ?? new Error('リモートイベントの保存に失敗しました。'));
  });
}

export async function markEventsSynced(events) {
  if (!events || events.length === 0) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_EVENTS, 'readwrite');
    const store = tx.objectStore(STORE_EVENTS);
    for (const ev of events) {
      const uid = makeUid(ev);
      const req = store.get(uid);
      req.onsuccess = () => {
        if (req.result) {
          store.put({ ...req.result, synced: true });
        }
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('同期フラグ更新失敗'));
  });
}

export async function getAllEvents(rosterVersion = null) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_EVENTS, 'readonly');
    const store = tx.objectStore(STORE_EVENTS);
    const req = rosterVersion
      ? store.index('by_roster').getAll(rosterVersion)
      : store.getAll();
    req.onsuccess = () => resolve(req.result ?? []);
    req.onerror = () => reject(req.error ?? new Error('イベント読込失敗'));
  });
}

export async function getUnsyncedLocalEvents(rosterVersion, deviceId) {
  const all = await getAllEvents(rosterVersion);
  return all.filter((e) => !e.synced && (!deviceId || e.deviceId === deviceId));
}

export async function resetRosterEvents(rosterVersion) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_EVENTS, STORE_KV], 'readwrite');
    const store = tx.objectStore(STORE_EVENTS);
    const req = rosterVersion
      ? store.index('by_roster').getAllKeys(rosterVersion)
      : store.getAllKeys();
    req.onsuccess = () => {
      for (const k of req.result ?? []) {
        store.delete(k);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('イベント削除失敗'));
  });
}

/**
 * 終了後：アプリ内データ（IndexedDB / localStorage / Cache Storage）を完全削除。
 */
export async function clearAllData() {
  if (dbPromise) {
    try {
      const db = await dbPromise;
      db.close();
    } catch {
      // ignore
    }
    dbPromise = null;
  }

  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 削除に失敗しました'));
    req.onblocked = () => resolve();
  });

  try {
    localStorage.clear();
  } catch {
    // ignore
  }

  if (typeof caches !== 'undefined') {
    const names = await caches.keys();
    await Promise.all(names.map((n) => caches.delete(n)));
  }
}
