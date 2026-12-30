#!/usr/bin/env node
// 自動検証テストスイート（仕様書6章のロジック・異常系・整合性チェック）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  computeCurrentState,
  eventsToCsv,
  formatJstIso,
  formatJstTime,
  getGojuonRow,
  matchesQuery,
  normalizeClass,
  normalizeText,
  summarizeCounts,
} from '../app/js/normalize.js';
import { createDummyRoster } from '../app/js/dummy-roster.js';
import { cleanBaseUrl } from '../app/js/sync.js';
import { mergeLogs } from './merge-logs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'app');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log('第74期 受付システム 自動テスト開始\n');

// 1. 正規化・検索
test('normalizeText: 全半角・空白・カタカナ吸収', () => {
  assert.equal(normalizeText('タナカ　ケンタ'), 'たなかけんた');
  assert.equal(normalizeText('  田中 健太 '), '田中健太');
  assert.equal(normalizeText('ＡＢＣ　123'), 'abc123');
});

test('normalizeClass: 組表記ゆれ統一', () => {
  assert.equal(normalizeClass('A'), 'A組');
  assert.equal(normalizeClass('ｂ組'), 'B組');
  assert.equal(normalizeClass('C クラス'), 'C組');
  assert.equal(normalizeClass('4'), 'D組');
});

test('getGojuonRow: 濁音・半濁音を含む五十音分類', () => {
  assert.equal(getGojuonRow('がとう'), 'か');
  assert.equal(getGojuonRow('ばば'), 'は');
  assert.equal(getGojuonRow('ぱく'), 'は');
  assert.equal(getGojuonRow('タカハシ'), 'た');
  assert.equal(getGojuonRow('わだ'), 'わ');
});

test('matchesQuery: 前方一致・部分一致・カタカナ検索', () => {
  const e = { name: '高橋 陽菜', kana: 'たかはし ひな' };
  assert.equal(matchesQuery(e, 'タカ'), true);
  assert.equal(matchesQuery(e, 'ひな'), true);
  assert.equal(matchesQuery(e, '橋陽'), true);
  assert.equal(matchesQuery(e, 'さとう'), false);
});

test('formatJstIso / formatJstTime: JST形式', () => {
  const iso = formatJstIso(new Date('2027-01-03T08:25:10Z'));
  assert.equal(iso, '2027-01-03T17:25:10+09:00');
  assert.equal(formatJstTime(iso), '17:25:10');
});

// 2. 架空名簿120件
test('dummy-roster: 件数・ID一意・個人情報なし・要確認2件・同姓同名1組', () => {
  const roster = createDummyRoster();
  assert.equal(roster.entries.length, 120);
  const byClass = { A組: 0, B組: 0, C組: 0, D組: 0 };
  const ids = new Set();
  const piiForbidden = ['email', 'phone', 'tel', 'mail', 'payment', 'allergy'];
  let preCount = 0;
  let tanakaCount = 0;
  for (const e of roster.entries) {
    byClass[e.className]++;
    assert.ok(!ids.has(e.checkinId), `Duplicate ID: ${e.checkinId}`);
    ids.add(e.checkinId);
    for (const k of piiForbidden) assert.equal(k in e, false, `Forbidden PII key: ${k}`);
    if (e.preCheckRequired) preCount++;
    if (e.name === '田中 健太') tanakaCount++;
  }
  assert.deepEqual(byClass, { A組: 31, B組: 26, C組: 33, D組: 30 });
  assert.equal(preCount, 2);
  assert.equal(tanakaCount, 2);
});

// 3. 状態リデューサー（重複排除・取消後再受付・競合検出・同姓同名フラグ）
test('computeCurrentState: 重複排除・取消後の再受付・端末間競合検出', () => {
  const roster = createDummyRoster();
  const idA = roster.entries.find((e) => e.className === 'A組' && e.name !== '田中 健太').checkinId;
  const idB = roster.entries.find((e) => e.className === 'B組').checkinId;
  const tanakaId = roster.entries.find((e) => e.name === '田中 健太').checkinId;

  const events = [
    // idA: 受付→重複→取消→再受付
    { rosterVersion: roster.version, checkinId: idA, deviceId: 'PC-AB', opSeq: 1, opType: 'checkin', mode: 'online', clientTimeJst: '2027-01-03T17:21:00+09:00', operatorName: '小泉' },
    { rosterVersion: roster.version, checkinId: idA, deviceId: 'PC-AB', opSeq: 1, opType: 'checkin', mode: 'online', clientTimeJst: '2027-01-03T17:21:00+09:00', operatorName: '小泉' },
    { rosterVersion: roster.version, checkinId: idA, deviceId: 'PC-AB', opSeq: 2, opType: 'cancel', mode: 'online', clientTimeJst: '2027-01-03T17:21:05+09:00', operatorName: '小泉' },
    { rosterVersion: roster.version, checkinId: idA, deviceId: 'PC-AB', opSeq: 3, opType: 'checkin', mode: 'offline', clientTimeJst: '2027-01-03T17:22:00+09:00', operatorName: '小泉' },
    // idB: 2端末から重複受付（競合）
    { rosterVersion: roster.version, checkinId: idB, deviceId: 'PC-AB', opSeq: 4, opType: 'checkin', mode: 'online', clientTimeJst: '2027-01-03T17:23:00+09:00', operatorName: '小泉' },
    { rosterVersion: roster.version, checkinId: idB, deviceId: 'IPAD-CD', opSeq: 1, opType: 'checkin', mode: 'offline', clientTimeJst: '2027-01-03T17:23:30+09:00', operatorName: '乾' },
  ];

  const st = computeCurrentState(roster.version, roster.entries, events);
  assert.equal(st.duplicateCount, 1);
  assert.equal(st.byId.get(idA).status, 'checked_in');
  assert.equal(st.byId.get(idA).checkedInAt, '2027-01-03T17:22:00+09:00');
  assert.equal(st.byId.get(idB).hasConflict, true);
  assert.equal(st.conflicts.length, 1);
  assert.equal(st.byId.get(tanakaId).sameNameCount, 2);

  const sum = summarizeCounts(st.byId, ['A組', 'B組']);
  assert.equal(sum.assignedTotal, 57);
  assert.equal(sum.assignedCheckedIn, 2);
});

// 4. CSV 出力確認
test('eventsToCsv: BOM付きUTF-8 CSV出力', () => {
  const csv = eventsToCsv([
    {
      rosterVersion: 'v1',
      checkinId: 'R74-A001',
      deviceId: 'PC-AB',
      opSeq: 1,
      opType: 'checkin',
      mode: 'online',
      clientTimeJst: '2027-01-03T17:20:00+09:00',
      operatorName: '小泉',
      note: 'メモ,テスト',
    },
  ]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"メモ,テスト"'));
});

// 5. mergeLogs（二重取込・版不一致・未知ID・紙記録・取消時刻非推測）
test('mergeLogs: 異常系・紙控え統合・取消ID除外', () => {
  const roster = createDummyRoster();
  const id1 = roster.entries[0].checkinId;
  const id2 = roster.entries[1].checkinId;
  const id3 = roster.entries[2].checkinId;

  const log1 = {
    file: 'pc.json',
    data: {
      rosterVersion: roster.version,
      events: [
        { rosterVersion: roster.version, checkinId: id1, deviceId: 'PC-AB', opSeq: 1, opType: 'checkin', mode: 'online', clientTimeJst: '2027-01-03T17:20:00+09:00', operatorName: '小泉' },
        { rosterVersion: roster.version, checkinId: id2, deviceId: 'PC-AB', opSeq: 2, opType: 'checkin', mode: 'online', clientTimeJst: '2027-01-03T17:21:00+09:00', operatorName: '小泉' },
        { rosterVersion: roster.version, checkinId: id2, deviceId: 'PC-AB', opSeq: 3, opType: 'cancel', mode: 'online', clientTimeJst: '2027-01-03T17:21:04+09:00', operatorName: '小泉', note: 'undo_toast' },
        { rosterVersion: roster.version, checkinId: 'R74-UNKNOWN', deviceId: 'PC-AB', opSeq: 4, opType: 'checkin', mode: 'offline', clientTimeJst: '2027-01-03T17:25:00+09:00', operatorName: '小泉' },
      ],
    },
  };
  const logDup = { file: 'pc_copy.json', data: log1.data };
  const logWrongVer = {
    file: 'old.json',
    data: {
      rosterVersion: 'old-version-000',
      events: [
        { rosterVersion: 'old-version-000', checkinId: id3, deviceId: 'PC-AB', opSeq: 1, opType: 'checkin', mode: 'offline', clientTimeJst: '2027-01-03T17:22:00+09:00', operatorName: '小泉' },
      ],
    },
  };

  const paperRows = [
    { 受付ID: id3, 受付時刻: '', クラス: roster.entries[2].className, 氏名: roster.entries[2].name, 理由: '故障控え' },
    { 受付ID: '', 受付時刻: '17:35', クラス: 'D組', 氏名: '飛び入り 太郎', 理由: '名簿外' },
  ];

  const res = mergeLogs({ roster, logPayloads: [log1, logDup, logWrongVer], paperRows });
  assert.equal(res.versionErrors.length, 1);
  assert.equal(res.state.duplicateCount, 4);
  assert.equal(res.state.unknownEvents.length, 1);
  assert.equal(res.cancelledList.length, 1);
  assert.equal(res.paperCheckins.length, 1);
  assert.equal(res.paperUnknown.length, 1);
  assert.equal(res.ledgerUpdateRows.length, 2); // id1 + id3 (paper)
  const id3Row = res.ledgerUpdateRows.find((r) => r['受付ID'] === id3);
  assert.equal(id3Row['受付日時'], ''); // 不明時刻は推測せず空欄
  assert.equal(id3Row['受付方法'], '手動');
});

// 6. build-roster CLI diff / build
test('build-roster CLI: diff (118一致＋2+2差分＋同読み候補) & build (JSON/対応表/印刷HTML)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reunion74-test-'));
  try {
    const formLines = ['クラス,氏名,ふりがな'];
    const ledgerLines = ['クラス,氏名,ふりがな'];
    for (let i = 1; i <= 118; i++) {
      const cls = ['A組', 'B組', 'C組', 'D組'][i % 4];
      formLines.push(`${cls},テスト${i},てすと${i}`);
      ledgerLines.push(`${cls},テスト${i},てすと${i}`);
    }
    // 同読み表記ゆれ1組
    formLines.push('A組,髙橋 一郎,たかはし いちろう');
    ledgerLines.push('Ａ組,高橋　一郎,たかはし いちろう');
    // 片側のみ1件ずつ
    formLines.push('B組,申込のみ 花子,もうしこみのみ はなこ');
    ledgerLines.push('C組,台帳のみ 次郎,だいちょうのみ じろう');

    const formCsv = path.join(tmp, 'form.csv');
    const ledgerCsv = path.join(tmp, 'ledger.csv');
    const diffOut = path.join(tmp, 'diff.md');
    fs.writeFileSync(formCsv, formLines.join('\n'), 'utf8');
    fs.writeFileSync(ledgerCsv, ledgerLines.join('\n'), 'utf8');

    execFileSync(process.execPath, [path.join(ROOT, 'tools/build-roster.mjs'), 'diff', '--form', formCsv, '--ledger', ledgerCsv, '--out', diffOut]);
    const diffText = fs.readFileSync(diffOut, 'utf8');
    assert.ok(diffText.includes('**118件**'));
    assert.ok(diffText.includes('**2件**'));
    assert.ok(diffText.includes('**1組**'));

    // build
    const outDir = path.join(tmp, 'dist');
    execFileSync(process.execPath, [path.join(ROOT, 'tools/build-roster.mjs'), 'build', '--input', formCsv, '--version', 'v20270102-test', '--outdir', outDir]);
    const builtJson = JSON.parse(fs.readFileSync(path.join(outDir, 'roster-v20270102-test.json'), 'utf8'));
    assert.equal(builtJson.entries.length, 120);
    assert.ok(fs.existsSync(path.join(outDir, 'id-mapping-v20270102-test.private.csv')));
    const html = fs.readFileSync(path.join(outDir, 'printable-v20270102-test.html'), 'utf8');
    assert.ok(html.includes('紙控え｜PC列（A組・B組）'));
    assert.ok(html.includes('紙控え｜iPad列（C組・D組）'));
    assert.ok(html.includes('全クラス五十音索引'));
    assert.ok(html.includes('当日 要確認シート'));
    assert.ok(html.includes('先生 到着記録シート'));
    assert.ok(html.includes('R74-A001'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 7. Service Worker プリキャッシュ整合性チェック
test('sw.js: プリキャッシュの全ファイルが実在する', () => {
  const swSrc = fs.readFileSync(path.join(APP_DIR, 'sw.js'), 'utf8');
  const m = swSrc.match(/PRECACHE_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(m, 'PRECACHE_ASSETS が見つかりません');
  const assets = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.ok(assets.length >= 8);
  for (const a of assets) {
    if (a === './') continue;
    const p = path.resolve(APP_DIR, a);
    assert.ok(fs.existsSync(p), `Missing precache asset: ${a} (${p})`);
  }
});

// 8. cleanBaseUrl: /rest/v1 や末尾スラッシュを正規化
test('cleanBaseUrl: /rest/v1 や末尾スラッシュ除去', () => {
  assert.equal(cleanBaseUrl('https://abc.supabase.co/rest/v1/'), 'https://abc.supabase.co');
  assert.equal(cleanBaseUrl('https://abc.supabase.co/rest/v1/checkin_events'), 'https://abc.supabase.co');
  assert.equal(cleanBaseUrl('  https://abc.supabase.co///  '), 'https://abc.supabase.co');
});

// 9. 全JS / MJS の構文チェック
test('全 .js / .mjs ファイル構文チェック (node --check)', () => {
  const targets = [
    path.join(APP_DIR, 'sw.js'),
    ...fs.readdirSync(path.join(APP_DIR, 'js')).map((f) => path.join(APP_DIR, 'js', f)),
    ...fs.readdirSync(path.join(ROOT, 'tools')).filter((f) => f.endsWith('.mjs')).map((f) => path.join(ROOT, 'tools', f)),
  ];
  for (const file of targets) {
    execFileSync(process.execPath, ['--check', file]);
  }
});

console.log(`\n全 ${passed} 件のテストが成功しました。`);
