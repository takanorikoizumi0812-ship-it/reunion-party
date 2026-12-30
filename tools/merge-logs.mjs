#!/usr/bin/env node
// 操作ログ照合・重複排除・競合検出・台帳反映CSV生成ツール
//
// 使い方:
//   node tools/merge-logs.mjs \
//     --roster dist/roster-v20270102-1.json \
//     --logs pc.json,ipad.json \
//     [--paper paper.csv] \
//     [--ledger current-ledger.csv] \
//     [--outdir dist-merge]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLASS_ORDER,
  computeCurrentState,
  formatJstIso,
  normalizeClass,
  normalizeText,
  summarizeCounts,
} from '../app/js/normalize.js';
import { csvToObjects, pickField, toCsv } from './csv.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

export function mergeLogs({ roster, logPayloads, paperRows = [], ledgerRows = [] }) {
  const allEvents = [];
  const versionErrors = [];

  for (const p of logPayloads) {
    const fileVersion = p.data?.rosterVersion;
    if (fileVersion && fileVersion !== roster.version) {
      versionErrors.push({
        file: p.file,
        expected: roster.version,
        actual: fileVersion,
      });
      continue;
    }
    const events = Array.isArray(p.data?.events) ? p.data.events : Array.isArray(p.data) ? p.data : [];
    for (const ev of events) {
      allEvents.push(ev);
    }
  }

  const state = computeCurrentState(roster.version, roster.entries, allEvents);
  const summary = summarizeCounts(state.byId, CLASS_ORDER);

  // 紙の記録（故障時控え・要確認シート）との突合
  const paperCheckins = [];
  const paperUnknown = [];
  for (const row of paperRows) {
    const id = pickField(row, ['受付ID', 'checkinId', 'ID']);
    const time = pickField(row, ['受付時刻', '時刻', 'clientTimeJst', 'time']);
    const cls = normalizeClass(pickField(row, ['クラス', '組', 'class']));
    const name = pickField(row, ['氏名', '名前', 'name']);
    const note = pickField(row, ['理由', '備考', 'note']);

    if (id && state.byId.has(id)) {
      const rec = state.byId.get(id);
      paperCheckins.push({ checkinId: id, name: rec.name, className: rec.className, time, note, matched: true });
      if (rec.status !== 'checked_in') {
        rec.status = 'checked_in';
        rec.checkedInAt = time || ''; // 不明時刻は推測せず空欄のまま
        rec.paperOverride = true;
      }
    } else {
      paperUnknown.push({ checkinId: id, className: cls, name, time, note });
    }
  }

  // 既存台帳との差異チェック（指定された場合のみ）
  const ledgerDiffs = [];
  if (ledgerRows.length > 0) {
    const ledgerByKey = new Map();
    for (const row of ledgerRows) {
      const cls = normalizeClass(pickField(row, ['クラス', '組']));
      const name = pickField(row, ['氏名', '名前']);
      const checked = pickField(row, ['受付済み', '受付済', '状態']);
      ledgerByKey.set(`${cls}::${normalizeText(name)}`, { checked, row });
    }
    for (const rec of state.byId.values()) {
      const k = `${rec.className}::${normalizeText(rec.name)}`;
      const l = ledgerByKey.get(k);
      if (!l) {
        ledgerDiffs.push({ checkinId: rec.checkinId, name: rec.name, reason: '既存台帳に見つかりません' });
      } else if (/^(1|true|済|受付済|受付済み|○)$/i.test(l.checked) && rec.status !== 'checked_in') {
        ledgerDiffs.push({ checkinId: rec.checkinId, name: rec.name, reason: '既存台帳では受付済みだがログでは未受付/取消' });
      }
    }
  }

  // 再集計（紙突合後）
  const finalSummary = summarizeCounts(state.byId, CLASS_ORDER);

  // 台帳更新CSV（受付済み・取消・競合を推測せず明確に分ける）
  const ledgerUpdateRows = [];
  const cancelledList = [];

  for (const rec of state.byId.values()) {
    const hasCancelHistory = rec.history.some((h) => h.opType === 'cancel');
    if (hasCancelHistory && rec.status !== 'checked_in') {
      cancelledList.push({
        checkinId: rec.checkinId,
        className: rec.className,
        name: rec.name,
        lastOpTime: rec.lastOp?.clientTimeJst ?? '',
        reason: rec.lastOp?.note ?? '',
      });
    }

    if (rec.status === 'checked_in' && !rec.hasConflict) {
      ledgerUpdateRows.push({
        受付ID: rec.checkinId,
        クラス: rec.className,
        氏名: rec.name,
        受付済み: '受付済み',
        受付日時: rec.checkedInAt ?? '', // 不明時刻は空欄（推測しない）
        受付方法: '手動',
        備考: rec.paperOverride ? '紙控え反映' : '',
      });
    }
  }

  return {
    versionErrors,
    state,
    summaryBeforePaper: summary,
    finalSummary,
    paperCheckins,
    paperUnknown,
    ledgerDiffs,
    cancelledList,
    ledgerUpdateRows,
  };
}

function buildReportMarkdown(roster, res, logFiles) {
  const lines = [
    `# 第74期 受付ログ照合レポート（${roster.version}）`,
    '',
    `- 照合日時（JST）: ${formatJstIso()}`,
    `- 読み込みログ: ${logFiles.map((f) => path.basename(f)).join(', ')}`,
    `- 重複排除件数（同一端末ID+操作番号）: ${res.state.duplicateCount}件`,
    `- 名簿版不一致エラー: **${res.versionErrors.length}件**`,
    `- 未知IDイベント: **${res.state.unknownEvents.length}件**`,
    `- 端末間競合（自動上書きせず要確認）: **${res.state.conflicts.length}件**`,
    `- モード切替記録: ${res.state.modeSwitchEvents.length}件`,
    '',
    '## クラス別集計（紙控え反映後）',
    '',
    '| クラス | 対象人数 | 受付済み | 未受付 |',
    '|---|---:|---:|---:|',
  ];

  for (const c of CLASS_ORDER) {
    const sc = res.finalSummary.byClass[c] ?? { total: 0, checkedIn: 0 };
    lines.push(`| ${c} | ${sc.total} | ${sc.checkedIn} | ${sc.total - sc.checkedIn} |`);
  }
  lines.push(
    `| **合計** | **${res.finalSummary.allTotal}** | **${res.finalSummary.allCheckedIn}** | **${res.finalSummary.allTotal - res.finalSummary.allCheckedIn}** |`
  );

  lines.push('', '## 名簿版不一致（取込拒否）');
  if (res.versionErrors.length === 0) lines.push('- なし');
  for (const ve of res.versionErrors) {
    lines.push(`- ${ve.file}: 期待=${ve.expected} / 実際=${ve.actual}`);
  }

  lines.push('', '## 端末間競合（要手動確認・台帳更新CSVから除外）');
  if (res.state.conflicts.length === 0) lines.push('- なし');
  for (const cf of res.state.conflicts) {
    lines.push(`- ${cf.checkinId} ${cf.className} ${cf.name}: ${cf.reason}`);
  }

  lines.push('', '## 未知IDイベント');
  if (res.state.unknownEvents.length === 0) lines.push('- なし');
  for (const u of res.state.unknownEvents) {
    lines.push(`- ${u.checkinId} (${u.deviceId}#${u.opSeq} ${u.opType} ${u.clientTimeJst})`);
  }

  lines.push('', '## 取消で終了したID（台帳更新CSVに自動反映しない）');
  if (res.cancelledList.length === 0) lines.push('- なし');
  for (const c of res.cancelledList) {
    lines.push(`- ${c.checkinId} ${c.className} ${c.name}（最終操作: ${c.lastOpTime} / ${c.reason}）`);
  }

  lines.push('', '## 紙控え・当日要確認シート');
  lines.push(`- 名簿照合できた紙記録: ${res.paperCheckins.length}件`);
  if (res.paperUnknown.length > 0) {
    lines.push(`- 名簿外の紙記録（要確認）: ${res.paperUnknown.length}件`);
    for (const pu of res.paperUnknown) {
      lines.push(`  - ${pu.className} ${pu.name}（時刻: ${pu.time || '不明'} / 理由: ${pu.note}）`);
    }
  }

  lines.push('', '## 既存台帳との差異');
  if (res.ledgerDiffs.length === 0) lines.push('- なし（または台帳CSV未指定）');
  for (const d of res.ledgerDiffs) {
    lines.push(`- ${d.checkinId} ${d.name}: ${d.reason}`);
  }

  lines.push('', '## モード切替履歴');
  if (res.state.modeSwitchEvents.length === 0) lines.push('- なし');
  for (const ms of res.state.modeSwitchEvents) {
    lines.push(`- ${ms.clientTimeJst} ${ms.deviceId} (${ms.operatorName}): ${ms.note}`);
  }

  lines.push('');
  return lines.join('\n');
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.roster || !args.logs) {
    console.error('使い方: node tools/merge-logs.mjs --roster <roster.json> --logs <file1.json,file2.json> [--paper paper.csv] [--ledger ledger.csv] [--outdir dist-merge]');
    process.exit(1);
  }

  const roster = JSON.parse(fs.readFileSync(args.roster, 'utf8'));
  const logFiles = String(args.logs).split(',').map((s) => s.trim()).filter(Boolean);
  const logPayloads = logFiles.map((file) => ({
    file,
    data: JSON.parse(fs.readFileSync(file, 'utf8')),
  }));
  const paperRows = args.paper ? csvToObjects(fs.readFileSync(args.paper, 'utf8')) : [];
  const ledgerRows = args.ledger ? csvToObjects(fs.readFileSync(args.ledger, 'utf8')) : [];

  const res = mergeLogs({ roster, logPayloads, paperRows, ledgerRows });
  const outDir = path.resolve(args.outdir ?? 'dist-merge');
  fs.mkdirSync(outDir, { recursive: true });

  const reportPath = path.join(outDir, `merge-report-${roster.version}.md`);
  const updateCsvPath = path.join(outDir, `ledger-update-${roster.version}.csv`);

  fs.writeFileSync(reportPath, buildReportMarkdown(roster, res, logFiles), 'utf8');
  fs.writeFileSync(
    updateCsvPath,
    toCsv(['受付ID', 'クラス', '氏名', '受付済み', '受付日時', '受付方法', '備考'], res.ledgerUpdateRows),
    'utf8'
  );

  console.log(`照合完了（受付済み反映対象: ${res.ledgerUpdateRows.length}件）`);
  console.log(`  レポート: ${reportPath}`);
  console.log(`  台帳反映CSV: ${updateCsvPath}`);

  if (res.versionErrors.length > 0) {
    console.error('警告: 名簿版が一致しないログファイルが含まれていたため取り込みを拒否しました。');
    process.exit(2);
  }
}
