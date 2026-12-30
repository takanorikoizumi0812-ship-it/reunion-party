// Supabase REST API ゼロ依存リアルタイム同期クライアント（ポーリング + 冪等UPSERT）
// 氏名・メール・電話・振込情報は一切送信せず、受付IDと操作ログのみ同期する。

const DEFAULT_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 2500;
const FAIL_THRESHOLD = 2; // 連続2回失敗（約5秒）でオフライン退避バナーを表示

export function cleanBaseUrl(url) {
  return String(url ?? '')
    .trim()
    .replace(/\/rest\/v1(?:\/.*)?$/i, '')
    .replace(/\/+$/, '');
}

function buildHeaders(config, extra = {}) {
  const key = String(config.supabaseAnonKey ?? '').trim();
  const secret = String(config.eventSecret ?? '').trim();
  const headers = {
    apikey: key,
    'x-event-secret': secret,
    'Content-Type': 'application/json',
    ...extra,
  };
  if (key.split('.').length === 3) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

async function fetchWithTimeout(url, options, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

export function isSupabaseConfigured(config) {
  return Boolean(
    config &&
      String(config.supabaseUrl ?? '').trim() &&
      String(config.supabaseAnonKey ?? '').trim() &&
      String(config.eventSecret ?? '').trim()
  );
}

/**
 * Supabase接続＆パスコード検証テスト。
 */
export async function testSupabaseConnection(config) {
  if (!isSupabaseConfigured(config)) {
    return {
      ok: false,
      status: 0,
      message: 'Project URL・anon key・イベントパスコードをすべて入力してください。',
    };
  }
  const base = cleanBaseUrl(config.supabaseUrl);
  if (/supabase\.com\/dashboard/i.test(base)) {
    return {
      ok: false,
      status: 0,
      message: 'ダッシュボードのURLではなく、Project URL（https://<project-ref>.supabase.co）を入力してください。',
    };
  }
  const url = `${base}/rest/v1/checkin_events?select=id&limit=1`;
  try {
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: buildHeaders(config),
    });
    if (res.ok) {
      return { ok: true, status: res.status, message: 'Supabase 接続OK（読み取り確認完了）' };
    }
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        message: '認証エラー：anon key またはイベントパスコードを確認してください。',
      };
    }
    return {
      ok: false,
      status: res.status,
      message: `接続エラー (HTTP ${res.status}): ${text.slice(0, 140)}`,
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      message: isAbort
        ? 'タイムアウト（5秒）：テザリングまたは回線状態を確認してください。'
        : `通信失敗：${err?.message ?? String(err)}`,
    };
  }
}

/**
 * 未送信のローカル操作イベントを冪等送信する。
 */
export async function pushEvents(config, unsyncedEvents) {
  if (!unsyncedEvents || unsyncedEvents.length === 0) return { ok: true, count: 0 };
  const base = cleanBaseUrl(config.supabaseUrl);
  const url = `${base}/rest/v1/checkin_events?on_conflict=roster_version,device_id,op_seq`;

  const payload = unsyncedEvents.map((ev) => ({
    roster_version: ev.rosterVersion,
    checkin_id: ev.checkinId,
    device_id: ev.deviceId,
    op_seq: Number(ev.opSeq),
    op_type: ev.opType,
    mode: ev.mode,
    client_time_jst: ev.clientTimeJst,
    operator_name: ev.operatorName,
    note: ev.note ?? '',
  }));

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: buildHeaders(config, {
      Prefer: 'resolution=ignore-duplicates,return=minimal',
    }),
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Push failed (HTTP ${res.status}): ${text.slice(0, 140)}`);
  }
  return { ok: true, count: unsyncedEvents.length };
}

/**
 * リモートの新着イベントを差分取得する。
 */
export async function pullEvents(config, rosterVersion, sinceId = 0) {
  const base = cleanBaseUrl(config.supabaseUrl);
  const encVer = encodeURIComponent(rosterVersion);
  const rows = [];
  let cursor = Number(sinceId) || 0;

  while (true) {
    const url = `${base}/rest/v1/checkin_events?roster_version=eq.${encVer}&id=gt.${cursor}&order=id.asc&limit=1000`;
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: buildHeaders(config),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Pull failed (HTTP ${res.status}): ${text.slice(0, 140)}`);
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.push(...batch);
    cursor = Number(batch[batch.length - 1].id ?? cursor);
    if (batch.length < 1000) break;
  }

  return { rows, lastId: cursor };
}

/**
 * 常時ミラー同期マネージャー（オンライン同期モード中のみ稼働）。
 */
export class SyncManager {
  constructor({ getConfig, getRosterVersion, getUnsynced, onSynced, onRemoteRows, onStatusChange }) {
    this.getConfig = getConfig;
    this.getRosterVersion = getRosterVersion;
    this.getUnsynced = getUnsynced;
    this.onSynced = onSynced;
    this.onRemoteRows = onRemoteRows;
    this.onStatusChange = onStatusChange;
    this.timer = null;
    this.running = false;
    this.inFlight = false;
    this.consecutiveFailures = 0;
    this.lastId = 0;
  }

  setLastId(id) {
    this.lastId = Number(id) || 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.consecutiveFailures = 0;
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_INTERVAL_MS);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async syncNow() {
    return this.tick();
  }

  async tick() {
    if (!this.running || this.inFlight) return;
    const config = this.getConfig();
    const rosterVersion = this.getRosterVersion();
    if (!config || config.mode !== 'online' || !rosterVersion || !isSupabaseConfigured(config)) {
      return;
    }

    this.inFlight = true;
    try {
      // 1. ローカル未送信を先に Push
      const unsynced = await this.getUnsynced(rosterVersion, config.deviceId);
      if (unsynced.length > 0) {
        await pushEvents(config, unsynced);
        await this.onSynced(unsynced);
      }

      // 2. リモート新着を Pull して IndexedDB ミラーへ反映
      const { rows, lastId } = await pullEvents(config, rosterVersion, this.lastId);
      if (rows.length > 0) {
        this.lastId = lastId;
        await this.onRemoteRows(rows, lastId);
      }

      this.consecutiveFailures = 0;
      this.onStatusChange({
        state: 'connected',
        message: '同期中',
        consecutiveFailures: 0,
        suggestOffline: false,
        lastSyncedAt: new Date(),
      });
    } catch (err) {
      this.consecutiveFailures++;
      const suggestOffline = this.consecutiveFailures >= FAIL_THRESHOLD;
      this.onStatusChange({
        state: suggestOffline ? 'disconnected' : 'retrying',
        message: suggestOffline
          ? '通信断（単独オフライン切替を推奨）'
          : '再接続中…',
        error: err?.message ?? String(err),
        consecutiveFailures: this.consecutiveFailures,
        suggestOffline,
      });
    } finally {
      this.inFlight = false;
    }
  }
}
