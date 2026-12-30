// 第74期 20歳の集い｜文字正規化・検索・状態計算（ブラウザ / Node 共通）

export const CLASS_ORDER = ['A組', 'B組', 'C組', 'D組'];
export const GOJUON_ROWS = ['あ', 'か', 'さ', 'た', 'な', 'は', 'ま', 'や', 'ら', 'わ'];

/**
 * 比較・検索用に文字列を正規化する。
 * - NFKC（全角英数・半角カナを統一）
 * - 前後・内部の空白（全角・半角・タブ）を除去
 * - カタカナをひらがなに変換
 * - 英字を小文字化
 */
export function normalizeText(input) {
  if (input === null || input === undefined) return '';
  let s = String(input).normalize('NFKC');
  s = s.replace(/[\s\u3000]+/g, '');
  s = s.replace(/[\u30a1-\u30f6]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
  return s.toLowerCase();
}

/**
 * クラス表記を 'A組'〜'D組' に統一する。
 */
export function normalizeClass(input) {
  if (input === null || input === undefined) return '';
  let s = String(input).normalize('NFKC').replace(/[\s\u3000]+/g, '').toUpperCase();
  if (/^[A-D]$/.test(s)) return `${s}組`;
  const m = s.match(/^([A-D])(組|クラス|クミ)$/);
  if (m) return `${m[1]}組`;
  const m2 = s.match(/^([1-4])(組)?$/);
  if (m2) {
    const map = { '1': 'A組', '2': 'B組', '3': 'C組', '4': 'D組' };
    return map[m2[1]];
  }
  return s;
}

/**
 * ふりがなの先頭文字から五十音行を返す。
 */
export function getGojuonRow(kana) {
  const norm = normalizeText(kana);
  if (!norm) return '他';
  const ch = norm[0];
  if ('あいうえおぁぃぅぇぉ'.includes(ch)) return 'あ';
  if ('かきくけこがぎぐげご'.includes(ch)) return 'か';
  if ('さしすせそざじずぜぞ'.includes(ch)) return 'さ';
  if ('たちつてとっだぢづでど'.includes(ch)) return 'た';
  if ('なにぬねの'.includes(ch)) return 'な';
  if ('はひふへほばびぶべぼぱぴぷぺぽ'.includes(ch)) return 'は';
  if ('まみむめも'.includes(ch)) return 'ま';
  if ('やゆよゃゅょ'.includes(ch)) return 'や';
  if ('らりるれろ'.includes(ch)) return 'ら';
  if ('わゐゑをんゎ'.includes(ch)) return 'わ';
  return '他';
}

/**
 * 氏名・ふりがなに対する前方一致／部分一致検索（空白・かな種差を吸収）。
 */
export function matchesQuery(entry, rawQuery) {
  const q = normalizeText(rawQuery);
  if (!q) return true;
  const nameNorm = entry._nameNorm ?? normalizeText(entry.name);
  const kanaNorm = entry._kanaNorm ?? normalizeText(entry.kana);
  return nameNorm.includes(q) || kanaNorm.includes(q);
}

/**
 * 日本時間 (JST) の ISO 8601 文字列を返す。例: 2027-01-03T17:23:45+09:00
 */
export function formatJstIso(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}:${get('second')}+09:00`;
}

/**
 * ISO文字列から HH:MM:SS を抽出する。
 */
export function formatJstTime(isoString) {
  if (!isoString) return '';
  const m = String(isoString).match(/T(\d{2}:\d{2}:\d{2})/);
  if (m) return m[1];
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return String(isoString);
  return formatJstIso(d).slice(11, 19);
}

/**
 * イベントの重複排除キー。
 */
export function eventKey(ev) {
  return `${ev.rosterVersion}::${ev.deviceId}::${ev.opSeq}`;
}

/**
 * 同姓同名カウント（正規化後のクラス不問氏名 & クラス内氏名）。
 */
export function buildDuplicateNameMap(rosterEntries) {
  const countsAll = new Map();
  const countsInClass = new Map();
  for (const e of rosterEntries) {
    const kAll = normalizeText(e.name);
    const kClass = `${e.className}::${kAll}`;
    countsAll.set(kAll, (countsAll.get(kAll) ?? 0) + 1);
    countsInClass.set(kClass, (countsInClass.get(kClass) ?? 0) + 1);
  }
  return { countsAll, countsInClass };
}

/**
 * 名簿と操作ログから現在の状態・競合・未知IDを決定論的に計算する。
 */
export function computeCurrentState(rosterVersion, rosterEntries, rawEvents = []) {
  const entryById = new Map();
  const { countsAll, countsInClass } = buildDuplicateNameMap(rosterEntries);

  for (const e of rosterEntries) {
    entryById.set(e.checkinId, {
      ...e,
      _nameNorm: normalizeText(e.name),
      _kanaNorm: normalizeText(e.kana),
      sameNameCount: countsAll.get(normalizeText(e.name)) ?? 1,
      sameNameInClassCount: countsInClass.get(`${e.className}::${normalizeText(e.name)}`) ?? 1,
      status: e.initialStatus === 'checked_in' ? 'checked_in' : 'pending',
      checkedInAt: e.initialCheckedInAt ?? null,
      lastOp: null,
      history: [],
      hasConflict: false,
      conflictReason: '',
    });
  }

  // 重複排除（rosterVersion + deviceId + opSeq）
  const dedupMap = new Map();
  const wrongVersionEvents = [];
  let duplicateCount = 0;

  for (const ev of rawEvents) {
    if (!ev) continue;
    if (rosterVersion && ev.rosterVersion && ev.rosterVersion !== rosterVersion) {
      wrongVersionEvents.push(ev);
      continue;
    }
    const key = eventKey(ev);
    if (dedupMap.has(key)) {
      duplicateCount++;
      continue;
    }
    dedupMap.set(key, ev);
  }

  // 時系列ソート（同一端末は opSeq 順を厳守）
  const sorted = Array.from(dedupMap.values()).sort((a, b) => {
    if (a.deviceId === b.deviceId) {
      return Number(a.opSeq) - Number(b.opSeq);
    }
    const ta = String(a.clientTimeJst ?? '');
    const tb = String(b.clientTimeJst ?? '');
    if (ta !== tb) return ta.localeCompare(tb);
    return String(a.deviceId ?? '').localeCompare(String(b.deviceId ?? ''));
  });

  const unknownEvents = [];
  const modeSwitchEvents = [];
  const conflicts = [];

  for (const ev of sorted) {
    if (ev.opType === 'mode_switch') {
      modeSwitchEvents.push(ev);
      continue;
    }
    if (ev.opType !== 'checkin' && ev.opType !== 'cancel') continue;

    const record = entryById.get(ev.checkinId);
    if (!record) {
      unknownEvents.push(ev);
      continue;
    }

    const prevOp = record.lastOp;
    const prevStatus = record.status;

    if (ev.opType === 'checkin') {
      // 複数端末が同じIDを同時に受付済みにしていた場合は競合フラグ
      if (prevOp && prevOp.deviceId !== ev.deviceId && prevStatus === 'checked_in') {
        record.hasConflict = true;
        record.conflictReason = `複数端末から重複受付 (${prevOp.deviceId} / ${ev.deviceId})`;
        conflicts.push({
          checkinId: ev.checkinId,
          name: record.name,
          className: record.className,
          reason: record.conflictReason,
          events: [prevOp, ev],
        });
      }
      record.status = 'checked_in';
      record.checkedInAt = ev.clientTimeJst || null;
    } else if (ev.opType === 'cancel') {
      // 別端末が記録した受付を他端末が取り消した場合は競合として確認対象にする
      if (prevOp && prevOp.deviceId !== ev.deviceId) {
        record.hasConflict = true;
        record.conflictReason = `別端末の操作後に取消 (${prevOp.deviceId} -> ${ev.deviceId})`;
        conflicts.push({
          checkinId: ev.checkinId,
          name: record.name,
          className: record.className,
          reason: record.conflictReason,
          events: [prevOp, ev],
        });
      }
      record.status = 'pending';
      record.checkedInAt = null;
    }

    record.lastOp = ev;
    record.history.push(ev);
  }

  return {
    byId: entryById,
    sortedEvents: sorted,
    unknownEvents,
    wrongVersionEvents,
    modeSwitchEvents,
    conflicts,
    duplicateCount,
  };
}

/**
 * クラス別・全体集計。
 */
export function summarizeCounts(byId, assignedClasses = CLASS_ORDER) {
  const assignedSet = new Set(assignedClasses);
  const byClass = {};
  for (const c of CLASS_ORDER) {
    byClass[c] = { total: 0, checkedIn: 0, preCheckRemaining: 0 };
  }
  let assignedTotal = 0;
  let assignedCheckedIn = 0;
  let assignedPreCheckRemaining = 0;
  let allTotal = 0;
  let allCheckedIn = 0;
  let allPreCheckRemaining = 0;
  let conflictCount = 0;

  for (const rec of byId.values()) {
    if (!byClass[rec.className]) {
      byClass[rec.className] = { total: 0, checkedIn: 0, preCheckRemaining: 0 };
    }
    const c = byClass[rec.className];
    c.total++;
    allTotal++;
    const isChecked = rec.status === 'checked_in';
    const isPreRem = Boolean(rec.preCheckRequired) && !isChecked;
    if (isChecked) {
      c.checkedIn++;
      allCheckedIn++;
    }
    if (isPreRem) {
      c.preCheckRemaining++;
      allPreCheckRemaining++;
    }
    if (rec.hasConflict) conflictCount++;

    if (assignedSet.has(rec.className)) {
      assignedTotal++;
      if (isChecked) assignedCheckedIn++;
      if (isPreRem) assignedPreCheckRemaining++;
    }
  }

  return {
    byClass,
    assignedTotal,
    assignedCheckedIn,
    assignedPreCheckRemaining,
    allTotal,
    allCheckedIn,
    allPreCheckRemaining,
    conflictCount,
  };
}

/**
 * 受付操作ログをUTF-8 BOM付きCSVに変換する（Excel / Sheets対応）。
 */
export function eventsToCsv(events) {
  const header = [
    '名簿版',
    '受付ID',
    '端末ID',
    '操作番号',
    '操作種別',
    '記録モード',
    '端末時刻_JST',
    '担当',
    '備考',
  ];
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [header.join(',')];
  for (const ev of events) {
    lines.push(
      [
        ev.rosterVersion,
        ev.checkinId,
        ev.deviceId,
        ev.opSeq,
        ev.opType,
        ev.mode,
        ev.clientTimeJst,
        ev.operatorName,
        ev.note ?? '',
      ]
        .map(esc)
        .join(',')
    );
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
