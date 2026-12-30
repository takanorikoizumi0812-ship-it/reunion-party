import {
  CLASS_ORDER,
  GOJUON_ROWS,
  computeCurrentState,
  escapeHtml,
  eventsToCsv,
  formatJstIso,
  formatJstTime,
  getGojuonRow,
  matchesQuery,
  summarizeCounts,
} from './normalize.js';
import { createDummyRoster } from './dummy-roster.js';
import {
  appendLocalEvent,
  clearAllData,
  getAllEvents,
  getUnsyncedLocalEvents,
  isSimulatingWriteFailure,
  loadConfig,
  loadRoster,
  markEventsSynced,
  mergeRemoteEvents,
  resetRosterEvents,
  saveConfig,
  saveRoster,
  setSimulateWriteFailure,
  verifyStorageWritable,
} from './db.js';
import {
  SyncManager,
  isSupabaseConfigured,
  testSupabaseConnection,
} from './sync.js';

const PRESETS = {
  pc_ab: {
    deviceId: 'PC-AB',
    assignedClasses: ['A組', 'B組'],
    mode: 'online',
    defaultOperator: '小泉',
  },
  ipad_cd: {
    deviceId: 'IPAD-CD',
    assignedClasses: ['C組', 'D組'],
    mode: 'online',
    defaultOperator: '乾',
  },
  standalone_all: {
    deviceId: 'OFFLINE-ALL',
    assignedClasses: ['A組', 'B組', 'C組', 'D組'],
    mode: 'offline',
    defaultOperator: '乾',
  },
};

const state = {
  roster: null,
  config: {
    deviceId: 'PC-AB',
    operatorName: '小泉',
    assignedClasses: ['A組', 'B組'],
    mode: 'online',
    supabaseUrl: '',
    supabaseAnonKey: '',
    eventSecret: '',
    lastRemoteId: 0,
    started: false,
  },
  storageStatus: { ok: false, message: '確認中…' },
  swStatus: '確認中…',
  events: [],
  computed: null,
  activeTab: 'A組',
  activeGojuon: '全',
  searchQuery: '',
  inFlightIds: new Set(),
  undoState: null,
  syncInfo: { state: 'idle', message: '待機中', suggestOffline: false },
  confirmResolver: null,
};

const $ = (id) => document.getElementById(id);

const syncManager = new SyncManager({
  getConfig: () => state.config,
  getRosterVersion: () => state.roster?.version ?? null,
  getUnsynced: (ver, devId) => getUnsyncedLocalEvents(ver, devId),
  onSynced: async (events) => {
    await markEventsSynced(events);
    await reloadEventsAndRender();
  },
  onRemoteRows: async (rows, lastId) => {
    await mergeRemoteEvents(rows);
    state.config.lastRemoteId = lastId;
    await saveConfig(state.config);
    await reloadEventsAndRender();
  },
  onStatusChange: (info) => {
    state.syncInfo = info;
    renderSyncStatus();
  },
});

function initStickyOffset() {
  const topbar = document.querySelector('.topbar');
  if (!topbar) return;
  const update = () => {
    const h = Math.ceil(topbar.getBoundingClientRect().height);
    document.documentElement.style.setProperty('--topbar-h', `${h}px`);
  };
  update();
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(update).observe(topbar);
  }
  window.addEventListener('resize', update);
}

/* ============ 初期化 ============ */
async function init() {
  registerServiceWorker();
  bindEvents();
  initStickyOffset();

  state.storageStatus = await verifyStorageWritable();
  renderStorageStatus();

  const [savedRoster, savedConfig] = await Promise.all([
    loadRoster().catch(() => null),
    loadConfig().catch(() => null),
  ]);

  if (savedRoster) state.roster = savedRoster;
  if (savedConfig) {
    state.config = { ...state.config, ...savedConfig };
  }

  // 環境に合わせて lastRemoteId を設定
  syncManager.setLastId(state.config.lastRemoteId ?? 0);

  applyConfigToSetupForm();
  renderSetupSummary();
  updateStartButtonState();

  if (state.roster && state.config.started && state.storageStatus.ok) {
    await enterReceptionView();
  } else {
    showSetupView();
  }
}

function registerServiceWorker() {
  const el = $('check-sw');
  if (!('serviceWorker' in navigator)) {
    el.textContent = '非対応';
    el.className = 'pill pill-warn';
    return;
  }
  navigator.serviceWorker
    .register('./sw.js', { scope: './' })
    .then(async (reg) => {
      await navigator.serviceWorker.ready;
      el.textContent = reg.active ? '準備OK' : '登録済';
      el.className = 'pill pill-ok';
    })
    .catch(() => {
      el.textContent = '要HTTPS配信';
      el.className = 'pill pill-warn';
    });
}

function renderStorageStatus() {
  const badge = $('check-storage');
  const detail = $('storage-detail');
  if (state.storageStatus.ok) {
    badge.textContent = '保存OK';
    badge.className = 'pill pill-ok';
    detail.textContent = state.storageStatus.message;
  } else {
    badge.textContent = '保存不可';
    badge.className = 'pill pill-danger';
    detail.textContent = state.storageStatus.message;
  }
}

function renderSetupSummary() {
  const badge = $('check-roster');
  const summary = $('roster-summary');
  if (!state.roster) {
    badge.textContent = '未読込';
    badge.className = 'pill pill-warn';
    summary.textContent = '確定名簿JSONを読み込むか、テスト用の架空名簿120件を読み込んでください。';
  } else {
    const counts = countRosterByClass(state.roster.entries);
    badge.textContent = state.roster.version;
    badge.className = state.roster.isDummy ? 'pill pill-pending' : 'pill pill-ok';
    summary.textContent = `版: ${state.roster.version}${state.roster.isDummy ? '（テスト用架空名簿）' : ''} / 計${state.roster.entries.length}件（A:${counts['A組']} B:${counts['B組']} C:${counts['C組']} D:${counts['D組']}）`;
  }

  const syncBadge = $('check-sync-setup');
  if (isSupabaseConfigured(state.config)) {
    syncBadge.textContent = '設定済';
    syncBadge.className = 'pill pill-ok';
  } else {
    syncBadge.textContent = '未設定';
    syncBadge.className = 'pill pill-muted';
  }
}

function countRosterByClass(entries) {
  const c = { A組: 0, B組: 0, C組: 0, D組: 0 };
  for (const e of entries) {
    c[e.className] = (c[e.className] ?? 0) + 1;
  }
  return c;
}

function applyConfigToSetupForm() {
  $('input-device-id').value = state.config.deviceId ?? '';
  $('input-operator').value = state.config.operatorName ?? '';
  $('select-initial-mode').value = state.config.mode ?? 'online';
  $('input-sb-url').value = state.config.supabaseUrl ?? '';
  $('input-sb-key').value = state.config.supabaseAnonKey ?? '';
  $('input-sb-secret').value = state.config.eventSecret ?? '';

  const assignedSet = new Set(state.config.assignedClasses ?? []);
  document.querySelectorAll('.assigned-cb').forEach((cb) => {
    cb.checked = assignedSet.has(cb.value);
  });

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    const p = PRESETS[btn.dataset.preset];
    const match =
      p &&
      state.config.deviceId === p.deviceId &&
      p.assignedClasses.join(',') === (state.config.assignedClasses ?? []).join(',');
    btn.classList.toggle('active', match);
  });
}

function readConfigFromSetupForm() {
  const assignedClasses = Array.from(document.querySelectorAll('.assigned-cb'))
    .filter((cb) => cb.checked)
    .map((cb) => cb.value);

  state.config = {
    ...state.config,
    deviceId: $('input-device-id').value.trim(),
    operatorName: $('input-operator').value.trim(),
    assignedClasses,
    mode: $('select-initial-mode').value,
    supabaseUrl: $('input-sb-url').value.trim(),
    supabaseAnonKey: $('input-sb-key').value.trim(),
    eventSecret: $('input-sb-secret').value.trim(),
  };
}

function updateStartButtonState() {
  const reasons = [];
  if (!state.storageStatus.ok) reasons.push('端末内保存が利用できません');
  if (!state.roster) reasons.push('名簿が読み込まれていません');
  if (!state.config.deviceId) reasons.push('端末IDを入力してください');
  if (!state.config.operatorName) reasons.push('担当者名を入力してください');
  if (!state.config.assignedClasses || state.config.assignedClasses.length === 0) {
    reasons.push('担当クラスを1つ以上選択してください');
  }

  $('btn-start-reception').disabled = reasons.length > 0;
  $('start-blocker').textContent = reasons.length > 0 ? `未準備: ${reasons.join(' / ')}` : '準備OK：受付を開始できます';
  $('start-blocker').style.color = reasons.length > 0 ? 'var(--danger)' : 'var(--success)';
}

function showSetupView() {
  syncManager.stop();
  $('setup-view').classList.remove('hidden');
  $('reception-view').classList.add('hidden');
  renderSetupSummary();
  updateStartButtonState();
}

async function enterReceptionView() {
  $('setup-view').classList.add('hidden');
  $('reception-view').classList.remove('hidden');

  if (!state.activeTab || (state.activeTab !== '全組' && !CLASS_ORDER.includes(state.activeTab))) {
    state.activeTab = state.config.assignedClasses[0] ?? 'A組';
  } else if (!state.config.assignedClasses.includes(state.activeTab) && state.activeTab !== '全組') {
    state.activeTab = state.config.assignedClasses[0] ?? 'A組';
  }

  await reloadEventsAndRender();
  renderModeHeader();
  renderGojuonStrip();

  if (state.config.mode === 'online' && isSupabaseConfigured(state.config)) {
    syncManager.setLastId(state.config.lastRemoteId ?? 0);
    syncManager.start();
  } else {
    syncManager.stop();
    renderSyncStatus();
  }
}

/* ============ イベント・再描画 ============ */
async function reloadEventsAndRender() {
  if (!state.roster) return;
  state.events = await getAllEvents(state.roster.version);
  state.computed = computeCurrentState(state.roster.version, state.roster.entries, state.events);
  renderModeHeader();
  renderStats();
  renderClassTabs();
  renderRosterList();
}

function renderModeHeader() {
  const badge = $('mode-badge');
  const meta = $('meta-badge');
  const mode = state.config.mode;
  if (mode === 'online') {
    badge.textContent = 'オンライン同期';
    badge.className = 'mode-badge';
  } else if (mode === 'offline') {
    badge.textContent = '完全オフライン単独';
    badge.className = 'mode-badge offline';
  } else {
    badge.textContent = '閲覧専用（書込停止）';
    badge.className = 'mode-badge readonly';
  }
  meta.textContent = `${state.roster?.version ?? ''} | ${state.config.deviceId} | 担当:${state.config.operatorName}`;
  renderSyncStatus();
}

function renderSyncStatus() {
  const wrap = $('sync-indicator');
  const text = $('sync-text');
  const banner = $('offline-banner');
  const mode = state.config.mode;

  if (mode === 'offline') {
    wrap.className = 'sync-indicator offline';
    text.textContent = '端末内のみ記録';
    banner.classList.add('hidden');
    return;
  }
  if (mode === 'readonly') {
    wrap.className = 'sync-indicator';
    text.textContent = '書き込み停止中';
    banner.classList.add('hidden');
    return;
  }
  if (!isSupabaseConfigured(state.config)) {
    wrap.className = 'sync-indicator retrying';
    text.textContent = 'Supabase未設定（端末保存のみ）';
    banner.classList.add('hidden');
    return;
  }

  wrap.className = `sync-indicator ${state.syncInfo.state}`;
  text.textContent = state.syncInfo.message;
  banner.classList.toggle('hidden', !state.syncInfo.suggestOffline);
}

function renderStats() {
  if (!state.computed) return;
  const s = summarizeCounts(state.computed.byId, state.config.assignedClasses);
  const label = state.config.mode === 'offline' ? '全担当 受付済' : '担当 受付済';
  $('stat-assigned-label').textContent = label;
  $('stat-assigned-done').textContent = String(s.assignedCheckedIn);
  $('stat-assigned-total').textContent = String(s.assignedTotal);
  $('stat-precheck-rem').textContent = String(s.assignedPreCheckRemaining);
  $('stat-all-done').textContent = String(s.allCheckedIn);
  $('stat-all-total').textContent = String(s.allTotal);

  const conflictWrap = $('stat-conflict-wrap');
  if (s.conflictCount > 0) {
    conflictWrap.classList.remove('hidden');
    $('stat-conflict-count').textContent = String(s.conflictCount);
  } else {
    conflictWrap.classList.add('hidden');
  }
}

function renderClassTabs() {
  if (!state.computed) return;
  const s = summarizeCounts(state.computed.byId, state.config.assignedClasses);
  const assignedSet = new Set(state.config.assignedClasses);
  const container = $('class-tabs');
  const tabs = [...CLASS_ORDER, '全組'];

  container.innerHTML = tabs
    .map((tab) => {
      const isAssigned = tab === '全組' ? false : assignedSet.has(tab);
      const isActive = state.activeTab === tab;
      const done = tab === '全組' ? s.allCheckedIn : s.byClass[tab]?.checkedIn ?? 0;
      const total = tab === '全組' ? s.allTotal : s.byClass[tab]?.total ?? 0;
      return `<button type="button" role="tab" aria-selected="${isActive}"
        class="class-tab ${isAssigned ? 'assigned' : ''} ${isActive ? 'active' : ''}"
        data-tab="${tab}">
        ${tab}<span class="tab-count">${done}/${total}</span>
      </button>`;
    })
    .join('');

  container.querySelectorAll('.class-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      renderClassTabs();
      renderRosterList();
    });
  });
}

function renderGojuonStrip() {
  const container = $('gojuon-strip');
  const items = ['全', ...GOJUON_ROWS, '要確認'];
  container.innerHTML = items
    .map((ch) => {
      const isPre = ch === '要確認';
      const active = state.activeGojuon === ch;
      return `<button type="button"
        class="gojuon-btn ${isPre ? 'precheck-chip' : ''} ${active ? 'active' : ''}"
        data-gojuon="${ch}">${ch}</button>`;
    })
    .join('');

  container.querySelectorAll('.gojuon-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeGojuon = btn.dataset.gojuon;
      renderGojuonStrip();
      renderRosterList();
    });
  });
}

function renderRosterList() {
  if (!state.computed) return;
  const listEl = $('roster-list');
  const emptyEl = $('empty-state');

  const records = Array.from(state.computed.byId.values())
    .filter((rec) => {
      if (state.activeTab !== '全組' && rec.className !== state.activeTab) return false;
      if (state.activeGojuon === '要確認' && !rec.preCheckRequired && !rec.hasConflict) return false;
      if (state.activeGojuon !== '全' && state.activeGojuon !== '要確認') {
        if (getGojuonRow(rec.kana) !== state.activeGojuon) return false;
      }
      if (!matchesQuery(rec, state.searchQuery)) return false;
      return true;
    })
    .sort((a, b) => {
      if (state.activeTab === '全組' && a.className !== b.className) {
        return a.kana.localeCompare(b.kana, 'ja');
      }
      const k = a.kana.localeCompare(b.kana, 'ja');
      if (k !== 0) return k;
      return a.checkinId.localeCompare(b.checkinId);
    });

  $('filtered-count').textContent = `${records.length} 件`;

  if (records.length === 0) {
    listEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  const canWrite = state.config.mode !== 'readonly';

  listEl.innerHTML = records
    .map((rec) => {
      const isChecked = rec.status === 'checked_in';
      const isBusy = state.inFlightIds.has(rec.checkinId);
      const isDup = rec.sameNameCount > 1;
      const classes = ['roster-row'];
      if (isChecked) classes.push('checked-in');
      if (rec.preCheckRequired) classes.push('precheck');
      if (rec.hasConflict) classes.push('conflict');

      const badges = [];
      if (rec.preCheckRequired) {
        badges.push(`<span class="flag-badge flag-precheck">事前要確認${rec.preCheckNote ? `: ${escapeHtml(rec.preCheckNote)}` : ''}</span>`);
      }
      if (isDup) {
        badges.push(`<span class="flag-badge flag-dup">同姓同名注意（${rec.sameNameCount}名）</span>`);
      }
      if (rec.hasConflict) {
        badges.push(`<span class="flag-badge flag-conflict">競合要確認: ${escapeHtml(rec.conflictReason)}</span>`);
      }

      let actionHtml = '';
      if (!canWrite) {
        actionHtml = isChecked
          ? `<div class="checked-badge"><span class="checked-label">受付済</span><span class="checked-time">${escapeHtml(formatJstTime(rec.checkedInAt))}</span></div>`
          : `<span class="readonly-tag">閲覧専用</span>`;
      } else if (isChecked) {
        actionHtml = `
          <div class="checked-badge">
            <span class="checked-label">受付済</span>
            <span class="checked-time">${escapeHtml(formatJstTime(rec.checkedInAt))}</span>
          </div>
          <button type="button" class="btn-edit-cancel" data-action="cancel" data-id="${escapeHtml(rec.checkinId)}">訂正</button>
        `;
      } else {
        actionHtml = `
          <button type="button" class="btn-checkin" data-action="checkin" data-id="${escapeHtml(rec.checkinId)}" ${isBusy ? 'disabled' : ''}>
            ${isBusy ? '保存中…' : '受付'}
          </button>
        `;
      }

      return `
        <div class="${classes.join(' ')}" data-row-id="${escapeHtml(rec.checkinId)}">
          <div class="person-info">
            <div class="person-line-top">
              <span class="class-tag">${escapeHtml(rec.className)}</span>
              <span class="person-name">${escapeHtml(rec.name)}</span>
              <span class="person-id">${escapeHtml(rec.checkinId)}</span>
            </div>
            <div class="person-kana">${escapeHtml(rec.kana)}</div>
            ${badges.length > 0 ? `<div class="row-badges">${badges.join('')}</div>` : ''}
          </div>
          <div class="row-action">${actionHtml}</div>
        </div>
      `;
    })
    .join('');

  // ボタン自体のみイベント付与（行タップ・スクロールでの誤受付を完全に防ぐ）
  listEl.querySelectorAll('button[data-action="checkin"]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleCheckinClick(btn.dataset.id);
    });
  });
  listEl.querySelectorAll('button[data-action="cancel"]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleCancelClick(btn.dataset.id);
    });
  });
}

/* ============ 受付・取消処理 ============ */
function showErrorBanner(msg) {
  $('error-banner-text').textContent = msg;
  $('error-banner').classList.remove('hidden');
}

async function handleCheckinClick(checkinId) {
  if (state.config.mode === 'readonly') return;
  if (state.inFlightIds.has(checkinId)) return;
  const rec = state.computed?.byId.get(checkinId);
  if (!rec || rec.status === 'checked_in') return;

  // 事前要確認 or 同姓同名の場合は本人確認ダイアログを必須にする
  if (rec.preCheckRequired || rec.sameNameCount > 1) {
    const noteLines = [];
    if (rec.preCheckRequired) {
      noteLines.push(`<li><strong>事前要確認</strong>：${escapeHtml(rec.preCheckNote || '照合時の確認事項あり')}</li>`);
    }
    if (rec.sameNameCount > 1) {
      noteLines.push(`<li><strong>同姓同名（${rec.sameNameCount}名）</strong>：読み・クラス・本人確認が済んでいるか確かめてください。</li>`);
    }
    const ok = await askConfirm({
      title: '本人確認が必要です',
      bodyHtml: `
        <p><strong>${escapeHtml(rec.className)}　${escapeHtml(rec.name)}</strong>（${escapeHtml(rec.kana)}）</p>
        <p class="hint">ID: ${escapeHtml(rec.checkinId)}</p>
        <ul>${noteLines.join('')}</ul>
        <p>本人確認のうえ、受付を記録してよろしいですか？</p>
      `,
      okLabel: '本人確認済・受付する',
    });
    if (!ok) return;
  }

  state.inFlightIds.add(checkinId);
  renderRosterList();

  try {
    const ev = await appendLocalEvent({
      rosterVersion: state.roster.version,
      checkinId,
      deviceId: state.config.deviceId,
      opType: 'checkin',
      mode: state.config.mode === 'offline' ? 'offline' : 'online',
      clientTimeJst: formatJstIso(),
      operatorName: state.config.operatorName,
      note: rec.preCheckRequired ? 'precheck_confirmed' : '',
    });

    await reloadEventsAndRender();
    showUndoToast(rec, ev);

    if (state.config.mode === 'online' && isSupabaseConfigured(state.config)) {
      syncManager.syncNow();
    }
  } catch (err) {
    showErrorBanner(`受付を保存できませんでした（受付済みになっていません）：${err?.message ?? String(err)}`);
  } finally {
    state.inFlightIds.delete(checkinId);
    renderRosterList();
  }
}

async function handleCancelClick(checkinId) {
  if (state.config.mode === 'readonly') return;
  if (state.inFlightIds.has(checkinId)) return;
  const rec = state.computed?.byId.get(checkinId);
  if (!rec || rec.status !== 'checked_in') return;

  const ok = await askConfirm({
    title: '受付の取り消し確認',
    bodyHtml: `
      <p>以下の方の受付を取り消して「未受付」に戻します。</p>
      <p style="font-size:1.1rem;"><strong>${escapeHtml(rec.className)}　${escapeHtml(rec.name)}</strong>（${escapeHtml(rec.kana)}）</p>
      <p class="hint">ID: ${escapeHtml(rec.checkinId)} / 受付時刻: ${escapeHtml(formatJstTime(rec.checkedInAt))}</p>
      <p class="hint">取り消し履歴は操作ログに残ります。</p>
    `,
    okLabel: '取り消す',
    danger: true,
  });
  if (!ok) return;

  await performCancel(checkinId, 'manual_correction');
}

async function performCancel(checkinId, note) {
  state.inFlightIds.add(checkinId);
  renderRosterList();
  try {
    await appendLocalEvent({
      rosterVersion: state.roster.version,
      checkinId,
      deviceId: state.config.deviceId,
      opType: 'cancel',
      mode: state.config.mode === 'offline' ? 'offline' : 'online',
      clientTimeJst: formatJstIso(),
      operatorName: state.config.operatorName,
      note,
    });
    hideUndoToast();
    await reloadEventsAndRender();

    if (state.config.mode === 'online' && isSupabaseConfigured(state.config)) {
      syncManager.syncNow();
    }
  } catch (err) {
    showErrorBanner(`取り消しを保存できませんでした：${err?.message ?? String(err)}`);
  } finally {
    state.inFlightIds.delete(checkinId);
    renderRosterList();
  }
}

/* ============ Undo トースト ============ */
function showUndoToast(rec) {
  hideUndoToast();
  let remaining = 8;
  $('undo-text').textContent = `${rec.name}（${rec.className}）を受付しました`;
  $('undo-timer').textContent = `${remaining}秒後に自動で閉じます`;
  $('undo-toast').classList.remove('hidden');

  const timerId = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      hideUndoToast();
    } else {
      $('undo-timer').textContent = `${remaining}秒後に自動で閉じます`;
    }
  }, 1000);

  state.undoState = { checkinId: rec.checkinId, timerId };
}

function hideUndoToast() {
  if (state.undoState?.timerId) clearInterval(state.undoState.timerId);
  state.undoState = null;
  $('undo-toast').classList.add('hidden');
}

/* ============ 確認モーダル ============ */
function askConfirm({ title, bodyHtml, okLabel = '確定する', danger = false }) {
  return new Promise((resolve) => {
    $('confirm-title').textContent = title;
    $('confirm-body').innerHTML = bodyHtml;
    const okBtn = $('btn-confirm-ok');
    okBtn.textContent = okLabel;
    okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
    state.confirmResolver = resolve;
    $('confirm-modal').classList.remove('hidden');
  });
}

function closeConfirm(result) {
  $('confirm-modal').classList.add('hidden');
  if (state.confirmResolver) {
    const r = state.confirmResolver;
    state.confirmResolver = null;
    r(result);
  }
}

/* ============ 書き出し ============ */
function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function safeTimestampForFile() {
  return formatJstIso().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
}

async function exportLogsJson() {
  if (!state.roster) return;
  const events = await getAllEvents(state.roster.version);
  const cleanEvents = events.map(({ uid, ...rest }) => rest);
  const summary = summarizeCounts(
    computeCurrentState(state.roster.version, state.roster.entries, cleanEvents).byId,
    state.config.assignedClasses
  );
  const payload = {
    schema: 'reunion74-checkin-log-v1',
    exportedAtJst: formatJstIso(),
    rosterVersion: state.roster.version,
    deviceId: state.config.deviceId,
    operatorName: state.config.operatorName,
    mode: state.config.mode,
    assignedClasses: state.config.assignedClasses,
    summary,
    events: cleanEvents,
  };
  const filename = `checkin_${state.roster.version}_${state.config.deviceId}_${safeTimestampForFile()}.json`;
  triggerDownload(filename, JSON.stringify(payload, null, 2), 'application/json');
  $('export-status').textContent = `保存を実行しました: ${filename}（${cleanEvents.length}件）`;
}

async function exportLogsCsv() {
  if (!state.roster) return;
  const events = await getAllEvents(state.roster.version);
  const filename = `checkin_${state.roster.version}_${state.config.deviceId}_${safeTimestampForFile()}.csv`;
  triggerDownload(filename, eventsToCsv(events), 'text/csv;charset=utf-8');
  $('export-status').textContent = `CSV保存を実行しました: ${filename}（${events.length}件）`;
}

function exportTestFile() {
  const filename = `test_export_${safeTimestampForFile()}.txt`;
  const text = `第74期受付 テスト書き出し OK\n時刻(JST): ${formatJstIso()}\n端末ID: ${state.config.deviceId || '未設定'}\n`;
  triggerDownload(filename, text, 'text/plain;charset=utf-8');
  const el = $('export-status');
  if (el) el.textContent = `テストファイルを書き出しました: ${filename}`;
}

/* ============ モード切替 ============ */
async function switchMode(newMode) {
  if (!$('cb-mode-confirm').checked) {
    alert('「もう1台の端末の書き込み状態を確認しました」にチェックを入れてください。');
    return;
  }
  const prevMode = state.config.mode;
  state.config.mode = newMode;
  if (newMode === 'offline') {
    state.config.assignedClasses = [...CLASS_ORDER];
  }
  await saveConfig(state.config);

  if (state.roster) {
    try {
      await appendLocalEvent({
        rosterVersion: state.roster.version,
        checkinId: '__MODE_SWITCH__',
        deviceId: state.config.deviceId,
        opType: 'mode_switch',
        mode: newMode === 'offline' ? 'offline' : 'online',
        clientTimeJst: formatJstIso(),
        operatorName: state.config.operatorName,
        note: `${prevMode} -> ${newMode}`,
      });
    } catch (err) {
      showErrorBanner(`モード切替ログの保存に失敗: ${err?.message ?? String(err)}`);
    }
  }

  $('mode-modal').classList.add('hidden');
  $('cb-mode-confirm').checked = false;

  if (newMode === 'online' && isSupabaseConfigured(state.config)) {
    syncManager.start();
  } else {
    syncManager.stop();
  }

  await reloadEventsAndRender();
}

/* ============ 管理画面ログ描画 ============ */
function renderAdminLogs() {
  const tbody = $('admin-log-tbody');
  const recent = [...state.events]
    .sort((a, b) => String(b.clientTimeJst ?? '').localeCompare(String(a.clientTimeJst ?? '')))
    .slice(0, 30);

  if (recent.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#64748b;">まだ操作ログがありません</td></tr>';
    return;
  }
  tbody.innerHTML = recent
    .map(
      (ev) => `<tr>
        <td>${escapeHtml(formatJstTime(ev.clientTimeJst))}</td>
        <td>${escapeHtml(ev.opSeq)}</td>
        <td>${escapeHtml(ev.deviceId)}</td>
        <td>${escapeHtml(ev.opType)}</td>
        <td>${escapeHtml(ev.checkinId)}</td>
        <td>${escapeHtml(ev.mode)}</td>
        <td>${ev.synced ? '済' : '未'}</td>
        <td>${escapeHtml(ev.operatorName)}</td>
      </tr>`
    )
    .join('');
}

/* ============ イベントバインド ============ */
function bindEvents() {
  // プリセット
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = PRESETS[btn.dataset.preset];
      if (!p) return;
      state.config.deviceId = p.deviceId;
      state.config.assignedClasses = [...p.assignedClasses];
      state.config.mode = p.mode;
      if (!$('input-operator').value.trim()) {
        state.config.operatorName = p.defaultOperator;
      } else if (btn.dataset.preset === 'pc_ab') {
        state.config.operatorName = '小泉';
      } else if (btn.dataset.preset === 'ipad_cd') {
        state.config.operatorName = '乾';
      }
      applyConfigToSetupForm();
      readConfigFromSetupForm();
      updateStartButtonState();
    });
  });

  const persistSetupConfig = () => {
    readConfigFromSetupForm();
    if (state.storageStatus.ok && !isSimulatingWriteFailure()) {
      saveConfig(state.config).catch(() => {});
    }
  };

  ['input-device-id', 'input-operator', 'select-initial-mode', 'input-sb-url', 'input-sb-key', 'input-sb-secret'].forEach(
    (id) => {
      $(id).addEventListener('input', () => {
        readConfigFromSetupForm();
        renderSetupSummary();
        updateStartButtonState();
      });
      $(id).addEventListener('change', persistSetupConfig);
      $(id).addEventListener('blur', persistSetupConfig);
    }
  );
  document.querySelectorAll('.assigned-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      persistSetupConfig();
      updateStartButtonState();
    });
  });

  // 名簿読み込み
  $('btn-load-dummy').addEventListener('click', async () => {
    try {
      const dummy = createDummyRoster();
      await saveRoster(dummy);
      state.roster = dummy;
      state.config.lastRemoteId = 0;
      renderSetupSummary();
      updateStartButtonState();
    } catch (err) {
      alert(`名簿の保存に失敗しました: ${err?.message ?? String(err)}`);
    }
  });

  $('input-roster-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed.version || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
        throw new Error('名簿JSONの形式が不正です（version / entries が必要）');
      }
      await saveRoster(parsed);
      state.roster = parsed;
      state.config.lastRemoteId = 0;
      renderSetupSummary();
      updateStartButtonState();
    } catch (err) {
      alert(`名簿JSONを読み込めませんでした: ${err?.message ?? String(err)}`);
    } finally {
      e.target.value = '';
    }
  });

  // Supabase 接続テスト
  $('btn-test-sb').addEventListener('click', async () => {
    readConfigFromSetupForm();
    if (state.storageStatus.ok && !isSimulatingWriteFailure()) {
      saveConfig(state.config).catch(() => {});
    }
    const out = $('sb-test-result');
    out.textContent = '接続テスト中…';
    out.style.color = 'var(--ink-muted)';
    const res = await testSupabaseConnection(state.config);
    out.textContent = res.message;
    out.style.color = res.ok ? 'var(--success)' : 'var(--danger)';
  });

  $('btn-test-export-setup').addEventListener('click', exportTestFile);

  // 受付開始
  $('btn-start-reception').addEventListener('click', async () => {
    readConfigFromSetupForm();
    state.storageStatus = await verifyStorageWritable();
    renderStorageStatus();
    if (!state.storageStatus.ok) {
      updateStartButtonState();
      return;
    }
    state.config.started = true;
    await saveConfig(state.config);
    state.activeTab = state.config.assignedClasses[0] ?? 'A組';
    await enterReceptionView();
  });

  // 検索・ショートカット
  $('search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderRosterList();
  });
  $('btn-clear-search').addEventListener('click', () => {
    state.searchQuery = '';
    $('search-input').value = '';
    $('search-input').focus();
    renderRosterList();
  });
  $('btn-empty-reset').addEventListener('click', () => {
    state.searchQuery = '';
    state.activeGojuon = '全';
    $('search-input').value = '';
    renderGojuonStrip();
    renderRosterList();
  });
  document.addEventListener('keydown', (e) => {
    if ($('reception-view').classList.contains('hidden')) return;
    if (e.key === '/' && document.activeElement !== $('search-input') && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      $('search-input').focus();
    } else if (e.key === 'Escape' && document.activeElement === $('search-input')) {
      state.searchQuery = '';
      $('search-input').value = '';
      $('search-input').blur();
      renderRosterList();
    }
  });

  // Undo
  $('btn-undo').addEventListener('click', () => {
    if (!state.undoState) return;
    performCancel(state.undoState.checkinId, 'undo_toast');
  });

  // 確認モーダル
  $('btn-confirm-cancel').addEventListener('click', () => closeConfirm(false));
  $('btn-confirm-ok').addEventListener('click', () => closeConfirm(true));

  // トップバー・バナー
  $('btn-quick-backup').addEventListener('click', exportLogsJson);
  $('btn-open-mode').addEventListener('click', () => {
    $('cb-mode-confirm').checked = false;
    $('mode-modal').classList.remove('hidden');
  });
  $('btn-banner-switch').addEventListener('click', () => {
    $('cb-mode-confirm').checked = false;
    $('mode-modal').classList.remove('hidden');
  });
  $('btn-open-admin').addEventListener('click', () => {
    $('cb-sim-write-fail').checked = isSimulatingWriteFailure();
    renderAdminLogs();
    $('admin-modal').classList.remove('hidden');
  });
  $('btn-dismiss-error').addEventListener('click', () => $('error-banner').classList.add('hidden'));
  $('btn-banner-sim-off').addEventListener('click', () => {
    setSimulateWriteFailure(false);
    $('cb-sim-write-fail').checked = false;
    $('sim-fail-banner').classList.add('hidden');
  });

  // モード切替
  $('btn-mode-offline').addEventListener('click', () => switchMode('offline'));
  $('btn-mode-readonly').addEventListener('click', () => switchMode('readonly'));
  $('btn-mode-online').addEventListener('click', () => switchMode('online'));

  // 管理モーダル
  $('btn-export-json').addEventListener('click', exportLogsJson);
  $('btn-export-csv').addEventListener('click', exportLogsCsv);
  $('btn-export-test').addEventListener('click', exportTestFile);
  $('btn-sync-now').addEventListener('click', async () => {
    if (state.config.mode !== 'online' || !isSupabaseConfigured(state.config)) {
      $('export-status').textContent = 'オンライン同期モード＋Supabase設定時のみ同期できます。';
      return;
    }
    $('export-status').textContent = '同期を実行中…';
    await syncManager.syncNow();
    renderAdminLogs();
    $('export-status').textContent = `同期結果: ${state.syncInfo.message}`;
  });
  $('cb-sim-write-fail').addEventListener('change', (e) => {
    setSimulateWriteFailure(e.target.checked);
    $('sim-fail-banner').classList.toggle('hidden', !e.target.checked);
  });
  $('btn-back-to-setup').addEventListener('click', () => {
    $('admin-modal').classList.add('hidden');
    showSetupView();
  });

  // テスト受付ログのみリセット（名簿・Supabase設定は保持）
  $('btn-reset-local-events').addEventListener('click', async () => {
    if (!state.roster) return;
    const ok = await askConfirm({
      title: 'テスト受付ログのリセット',
      bodyHtml: `
        <p>この端末内の操作ログ（名簿版: <strong>${escapeHtml(state.roster.version)}</strong>）のみを削除し、全員を「未受付」に戻します。</p>
        <p class="hint">※ 名簿データと Supabase 接続設定はそのまま保持されます。</p>
        <p class="hint">※ <strong>Supabase 側にもテスト記録がある場合</strong>は、SQL Editor で <code>truncate table public.checkin_events restart identity;</code> を実行してください（未削除だと再同期で復活します）。</p>
      `,
      okLabel: 'この端末のログを消す',
      danger: true,
    });
    if (!ok) return;
    try {
      await resetRosterEvents(state.roster.version);
      state.config.lastRemoteId = 0;
      await saveConfig(state.config);
      syncManager.setLastId(0);
      hideUndoToast();
      await reloadEventsAndRender();
      renderAdminLogs();
      $('export-status').textContent = 'この端末のテスト受付ログをリセットしました（名簿・設定は保持）。';
    } catch (err) {
      showErrorBanner(`ログリセットに失敗しました: ${err?.message ?? String(err)}`);
    }
  });

  // 完全削除
  $('input-wipe-confirm').addEventListener('input', (e) => {
    $('btn-wipe-all').disabled = e.target.value.trim() !== '削除';
  });
  $('btn-wipe-all').addEventListener('click', async () => {
    if ($('input-wipe-confirm').value.trim() !== '削除') return;
    syncManager.stop();
    await clearAllData();
    alert('端末内データ（IndexedDB / キャッシュ）を削除しました。ダウンロードフォルダやFiles・ゴミ箱の出力ファイルも手動で削除してください。');
    location.reload();
  });

  // モーダル外クリックで閉じる
  document.querySelectorAll('[data-close-modal]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.closeModal;
      if (id === 'confirm-modal') {
        closeConfirm(false);
      } else {
        $(id).classList.add('hidden');
      }
    });
  });

  // ネットワーク復帰・切断イベント
  window.addEventListener('online', () => {
    if (state.config.mode === 'online' && isSupabaseConfigured(state.config)) {
      syncManager.syncNow();
    }
  });
  window.addEventListener('offline', () => {
    if (state.config.mode === 'online') {
      state.syncInfo = {
        state: 'disconnected',
        message: 'オフライン検出（単独切替を推奨）',
        suggestOffline: true,
      };
      renderSyncStatus();
    }
  });
}

init();
