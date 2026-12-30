#!/usr/bin/env node
// 名簿差分チェック・確定名簿生成・印刷用控えHTML生成ツール
//
// 使い方:
//   1) 既存2表の差分チェック（自動統合しない）:
//      node tools/build-roster.mjs diff --form form.csv --ledger ledger.csv [--out diff-report.md]
//
//   2) 確定名簿JSON・非公開ID対応表・印刷用HTML一式の生成:
//      node tools/build-roster.mjs build --input finalized.csv --version v20270102-1 [--outdir dist]
//
//   3) 架空名簿120件から印刷プレビューHTMLを生成:
//      node tools/build-roster.mjs build --dummy [--outdir dist-sample]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLASS_ORDER,
  escapeHtml,
  formatJstIso,
  normalizeClass,
  normalizeText,
} from '../app/js/normalize.js';
import { createDummyRoster } from '../app/js/dummy-roster.js';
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

function readRowIdentity(obj) {
  const className = normalizeClass(pickField(obj, ['クラス', '組', 'class', 'className']));
  const name = pickField(obj, ['氏名', '名前', 'お名前', 'name']);
  const kana = pickField(obj, ['ふりがな', 'フリガナ', 'よみ', '読み', 'kana']);
  return {
    className,
    name,
    kana,
    rowNumber: obj.__rowNumber,
    key: `${className}::${normalizeText(name)}`,
    kanaKey: `${className}::${normalizeText(kana)}`,
  };
}

function runDiff(args) {
  const formPath = args.form;
  const ledgerPath = args.ledger;
  if (!formPath || !ledgerPath) {
    console.error('使い方: node tools/build-roster.mjs diff --form <form.csv> --ledger <ledger.csv> [--out report.md]');
    process.exit(1);
  }

  const formRows = csvToObjects(fs.readFileSync(formPath, 'utf8')).map(readRowIdentity);
  const ledgerRows = csvToObjects(fs.readFileSync(ledgerPath, 'utf8')).map(readRowIdentity);

  const formByKey = new Map();
  const ledgerByKey = new Map();
  for (const r of formRows) formByKey.set(r.key, [...(formByKey.get(r.key) ?? []), r]);
  for (const r of ledgerRows) ledgerByKey.set(r.key, [...(ledgerByKey.get(r.key) ?? []), r]);

  const matched = [];
  const onlyForm = [];
  const onlyLedger = [];

  for (const [k, list] of formByKey.entries()) {
    if (ledgerByKey.has(k)) {
      matched.push({ key: k, form: list, ledger: ledgerByKey.get(k) });
    } else {
      onlyForm.push(...list);
    }
  }
  for (const [k, list] of ledgerByKey.entries()) {
    if (!formByKey.has(k)) {
      onlyLedger.push(...list);
    }
  }

  // 同クラス・同読み候補の検出（自動統合は絶対にしない）
  const sameKanaCandidates = [];
  for (const f of onlyForm) {
    for (const l of onlyLedger) {
      if (f.kanaKey && f.kanaKey === l.kanaKey) {
        sameKanaCandidates.push({ form: f, ledger: l });
      }
    }
  }

  const lines = [
    '# 名簿差分チェック結果（自動統合なし）',
    '',
    `- 実行日時（JST）: ${formatJstIso()}`,
    `- 申込回答CSV: ${path.basename(formPath)}（${formRows.length}件）`,
    `- 当日受付CSV: ${path.basename(ledgerPath)}（${ledgerRows.length}件）`,
    `- 完全一致（クラス＋正規化氏名）: **${matched.length}件**`,
    `- 申込回答のみ: **${onlyForm.length}件**`,
    `- 当日受付のみ: **${onlyLedger.length}件**`,
    `- 同クラス・同読みの候補（手動確認必須）: **${sameKanaCandidates.length}組**`,
    '',
    '## 申込回答のみにある行',
    ...(onlyForm.length === 0
      ? ['- なし']
      : onlyForm.map((r) => `- 行${r.rowNumber}: ${r.className} / ${r.name}（${r.kana}）`)),
    '',
    '## 当日受付のみにある行',
    ...(onlyLedger.length === 0
      ? ['- なし']
      : onlyLedger.map((r) => `- 行${r.rowNumber}: ${r.className} / ${r.name}（${r.kana}）`)),
    '',
    '## 同クラス・同読みの候補（自動統合しない）',
    ...(sameKanaCandidates.length === 0
      ? ['- なし']
      : sameKanaCandidates.map(
          (p) =>
            `- ${p.form.className} / 読み「${p.form.kana}」: 申込=${p.form.name}（行${p.form.rowNumber}） ⇄ 台帳=${p.ledger.name}（行${p.ledger.rowNumber}）`
        )),
    '',
    '> 元の申込履歴・変更連絡を幹事が確認し、必要に応じて本人確認のうえ採否を決定してください。未解決のまま残す案件は確定CSVの「要確認」列に `1` を記入します。',
    '',
  ];

  const report = lines.join('\n');
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, report, 'utf8');
    console.log(`差分レポートを保存しました: ${args.out}`);
  } else {
    console.log(report);
  }
}

export function renderPrintableHtml(roster) {
  const byClass = new Map(CLASS_ORDER.map((c) => [c, []]));
  for (const e of roster.entries) {
    if (!byClass.has(e.className)) byClass.set(e.className, []);
    byClass.get(e.className).push(e);
  }
  for (const list of byClass.values()) {
    list.sort((a, b) => a.kana.localeCompare(b.kana, 'ja'));
  }

  const allSorted = [...roster.entries].sort((a, b) => a.kana.localeCompare(b.kana, 'ja'));

  const renderRosterTable = (title, classes) => {
    const rowsHtml = classes
      .flatMap((c) => byClass.get(c) ?? [])
      .map(
        (e) => `<tr>
          <td class="col-chk">□</td>
          <td class="col-id">${escapeHtml(e.checkinId)}</td>
          <td class="col-cls">${escapeHtml(e.className)}</td>
          <td class="col-name">${escapeHtml(e.name)}${e.preCheckRequired ? ' <span class="badge">要確認</span>' : ''}</td>
          <td class="col-kana">${escapeHtml(e.kana)}</td>
          <td class="col-time"></td>
          <td class="col-note">${escapeHtml(e.preCheckNote ?? '')}</td>
        </tr>`
      )
      .join('\n');

    return `<section class="page-break">
      <h1>${escapeHtml(title)}</h1>
      <p class="meta">版: ${escapeHtml(roster.version)}${roster.isDummy ? '（テスト用架空名簿）' : ''}　／　故障・保存失敗切替時刻: ______ : ______</p>
      <table>
        <thead>
          <tr>
            <th class="col-chk">済</th>
            <th class="col-id">受付ID</th>
            <th class="col-cls">組</th>
            <th class="col-name">氏名</th>
            <th class="col-kana">ふりがな</th>
            <th class="col-time">受付時刻</th>
            <th class="col-note">備考</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </section>`;
  };

  const blankRows = (n, cols) =>
    Array.from({ length: n }, (_, i) => `<tr><td>${i + 1}</td>${'<td></td>'.repeat(cols)}</tr>`).join('\n');

  const indexRows = allSorted
    .map(
      (e) => `<tr>
        <td>${escapeHtml(e.kana)}</td>
        <td><strong>${escapeHtml(e.name)}</strong></td>
        <td>${escapeHtml(e.className)}</td>
        <td class="col-lane">${e.className === 'A組' || e.className === 'B組' ? 'PC（A・B列）' : 'iPad（C・D列）'}</td>
      </tr>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<title>第74期 20歳の集い｜紙控え・索引・記録シート（${escapeHtml(roster.version)}）</title>
<style>
  @page { size: A4 portrait; margin: 12mm; }
  body { font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", sans-serif; color: #111; font-size: 9.5pt; line-height: 1.3; margin: 0; }
  h1 { font-size: 13pt; margin: 0 0 4px; border-bottom: 2px solid #1e3a8a; padding-bottom: 3px; }
  .meta { font-size: 8.5pt; color: #444; margin: 0 0 8px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
  th, td { border: 1px solid #444; padding: 4px 6px; vertical-align: middle; }
  th { background: #e8eef7; font-size: 8.5pt; text-align: left; }
  tr { break-inside: avoid; }
  .page-break { page-break-after: always; }
  .page-break:last-child { page-break-after: auto; }
  .col-chk { width: 24px; text-align: center; font-size: 11pt; }
  .col-id { width: 78px; font-family: ui-monospace, monospace; font-size: 8.2pt; }
  .col-cls { width: 38px; text-align: center; }
  .col-name { width: 115px; font-weight: 700; }
  .col-kana { width: 115px; font-size: 8.2pt; color: #333; }
  .col-time { width: 64px; }
  .col-lane { width: 92px; text-align: center; font-weight: 700; }
  .badge { display: inline-block; padding: 1px 4px; background: #fef3c7; border: 1px solid #b45309; color: #92400e; font-size: 7pt; border-radius: 3px; }
  .two-col { column-count: 2; column-gap: 10px; }
  .two-col table { font-size: 7.8pt; }
  .two-col td, .two-col th { padding: 2px 4px; }
  .tall td { height: 28px; }
</style>
</head>
<body>
  ${renderRosterTable('紙控え｜PC列（A組・B組）', ['A組', 'B組'])}
  ${renderRosterTable('紙控え｜iPad列（C組・D組）', ['C組', 'D組'])}

  <section class="page-break">
    <h1>全クラス五十音索引（別列案内用）</h1>
    <p class="meta">版: ${escapeHtml(roster.version)}　／　別列に並ばれた方を案内するときに使用します（この紙への受付チェック記入は不要）</p>
    <div class="two-col">
      <table>
        <thead><tr><th>ふりがな</th><th>氏名</th><th>組</th><th>担当列</th></tr></thead>
        <tbody>${indexRows}</tbody>
      </table>
    </div>
  </section>

  <section class="page-break">
    <h1>当日 要確認シート（例外・名簿外・直前変更）</h1>
    <p class="meta">版: ${escapeHtml(roster.version)}　／　端末に見つからない方・飛び入り・同姓同名で即断できない方はこちらに記入し、後続の受付を止めないでください</p>
    <table class="tall">
      <thead>
        <tr>
          <th style="width:26px;">No</th>
          <th style="width:52px;">時刻</th>
          <th style="width:46px;">組</th>
          <th style="width:110px;">氏名（ふりがな）</th>
          <th style="width:140px;">理由（名簿外/表記差/同姓同名等）</th>
          <th style="width:58px;">判断</th>
          <th style="width:66px;">確認者</th>
          <th>メモ</th>
        </tr>
      </thead>
      <tbody>${blankRows(22, 7)}</tbody>
    </table>
  </section>

  <section>
    <h1>先生 到着記録シート（別導線・柳井案内／到着前は小泉対応）</h1>
    <p class="meta">版: ${escapeHtml(roster.version)}　／　先生方は学生列を通さずご案内し、こちらに到着時刻のみ記録してください</p>
    <table class="tall">
      <thead>
        <tr>
          <th style="width:26px;">No</th>
          <th style="width:62px;">到着時刻</th>
          <th style="width:150px;">お名前</th>
          <th style="width:80px;">案内担当</th>
          <th>備考</th>
        </tr>
      </thead>
      <tbody>${blankRows(18, 4)}</tbody>
    </table>
  </section>
</body>
</html>
`;
}

function runBuild(args) {
  const outDir = path.resolve(args.outdir ?? 'dist');
  fs.mkdirSync(outDir, { recursive: true });

  if (args.dummy) {
    const roster = createDummyRoster();
    const htmlPath = path.join(outDir, `printable-${roster.version}.html`);
    const jsonPath = path.join(outDir, `roster-${roster.version}.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(roster, null, 2), 'utf8');
    fs.writeFileSync(htmlPath, renderPrintableHtml(roster), 'utf8');
    console.log(`架空名簿サンプルを生成しました:`);
    console.log(`  JSON: ${jsonPath}`);
    console.log(`  印刷用HTML: ${htmlPath}`);
    return;
  }

  const inputPath = args.input;
  const version = args.version;
  if (!inputPath || !version) {
    console.error('使い方: node tools/build-roster.mjs build --input <finalized.csv> --version <vYYYYMMDD-1> [--outdir dist]');
    process.exit(1);
  }

  const rawRows = csvToObjects(fs.readFileSync(inputPath, 'utf8'));
  if (rawRows.length === 0) {
    console.error('エラー: 入力CSVが空です。');
    process.exit(1);
  }

  const prepared = [];
  const errors = [];
  const seenKeys = new Map();

  for (const obj of rawRows) {
    const className = normalizeClass(pickField(obj, ['クラス', '組', 'class', 'className']));
    const name = pickField(obj, ['氏名', '名前', 'お名前', 'name']);
    const kana = pickField(obj, ['ふりがな', 'フリガナ', 'よみ', '読み', 'kana']);
    const preRaw = pickField(obj, ['要確認', '事前要確認', 'preCheckRequired', 'precheck']);
    const preNote = pickField(obj, ['要確認メモ', '備考', 'preCheckNote']);
    const ledgerRef = pickField(obj, ['台帳行番号', '元行番号', 'ledgerRow', '行番号']) || String(obj.__rowNumber);

    if (!CLASS_ORDER.includes(className)) {
      errors.push(`行${obj.__rowNumber}: クラス「${className}」が不正です（A組〜D組のみ）`);
      continue;
    }
    if (!name || !kana) {
      errors.push(`行${obj.__rowNumber}: 氏名またはふりがなが空です`);
      continue;
    }

    const preCheckRequired = /^(1|true|yes|要|要確認|あり|○)$/i.test(preRaw);
    const key = `${className}::${normalizeText(name)}`;
    seenKeys.set(key, (seenKeys.get(key) ?? 0) + 1);

    prepared.push({
      className,
      name,
      kana,
      preCheckRequired,
      preCheckNote: preNote,
      ledgerRef,
      allowDup: Boolean(args['allow-duplicates']),
      key,
    });
  }

  if (!args['allow-duplicates']) {
    for (const [k, cnt] of seenKeys.entries()) {
      if (cnt > 1) {
        errors.push(`同一クラス内に同名（${k}）が${cnt}件あります。同姓同名を許容する場合は --allow-duplicates を付けて再実行してください。`);
      }
    }
  }

  if (errors.length > 0) {
    console.error('名簿検証エラー:');
    for (const e of errors) console.error('  - ' + e);
    process.exit(1);
  }

  // クラス順・ふりがな順でソートして不変IDを採番
  prepared.sort((a, b) => {
    const ci = CLASS_ORDER.indexOf(a.className) - CLASS_ORDER.indexOf(b.className);
    if (ci !== 0) return ci;
    const ki = a.kana.localeCompare(b.kana, 'ja');
    if (ki !== 0) return ki;
    return a.ledgerRef.localeCompare(b.ledgerRef);
  });

  const seqByClass = { A組: 0, B組: 0, C組: 0, D組: 0 };
  const entries = [];
  const mappingRows = [];

  for (const p of prepared) {
    seqByClass[p.className]++;
    const code = p.className[0];
    const checkinId = `R74-${code}${String(seqByClass[p.className]).padStart(3, '0')}`;
    const entry = {
      checkinId,
      className: p.className,
      name: p.name,
      kana: p.kana,
      initialStatus: 'pending',
      preCheckRequired: p.preCheckRequired,
    };
    if (p.preCheckNote) entry.preCheckNote = p.preCheckNote;
    entries.push(entry);

    mappingRows.push({
      受付ID: checkinId,
      クラス: p.className,
      氏名: p.name,
      台帳参照: p.ledgerRef,
      事前要確認: p.preCheckRequired ? '1' : '',
    });
  }

  const roster = {
    version,
    isDummy: false,
    generatedAt: formatJstIso(),
    counts: {
      A組: seqByClass['A組'],
      B組: seqByClass['B組'],
      C組: seqByClass['C組'],
      D組: seqByClass['D組'],
      total: entries.length,
    },
    entries,
  };

  const jsonPath = path.join(outDir, `roster-${version}.json`);
  const mapPath = path.join(outDir, `id-mapping-${version}.private.csv`);
  const htmlPath = path.join(outDir, `printable-${version}.html`);

  fs.writeFileSync(jsonPath, JSON.stringify(roster, null, 2), 'utf8');
  fs.writeFileSync(
    mapPath,
    toCsv(['受付ID', 'クラス', '氏名', '台帳参照', '事前要確認'], mappingRows),
    'utf8'
  );
  fs.writeFileSync(htmlPath, renderPrintableHtml(roster), 'utf8');

  console.log(`確定名簿一式を生成しました（版: ${version}, 計${entries.length}件）:`);
  console.log(`  端末読込用JSON: ${jsonPath}`);
  console.log(`  非公開ID対応表: ${mapPath}`);
  console.log(`  印刷用HTML控え: ${htmlPath}`);
}

// CLI エントリポイント（import時は実行しない）
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (cmd === 'diff') {
    runDiff(args);
  } else if (cmd === 'build') {
    runBuild(args);
  } else {
    console.error('使い方:');
    console.error('  node tools/build-roster.mjs diff --form <form.csv> --ledger <ledger.csv> [--out report.md]');
    console.error('  node tools/build-roster.mjs build --input <finalized.csv> --version <vYYYYMMDD-1> [--outdir dist]');
    console.error('  node tools/build-roster.mjs build --dummy [--outdir dist-sample]');
    process.exit(1);
  }
}
