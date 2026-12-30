# 第74期 20歳の集い｜幹事用受付システム 運用・セットアップガイド

仕様書: [同窓会_幹事用オフライン受付_仕様書.md](./同窓会_幹事用オフライン受付_仕様書.md)

## フォルダ構成

- `app/` … PC・iPad両対応のゼロビルド PWA（Service Worker＋IndexedDB＋Supabase同期）
- `supabase/schema.sql` … Supabase のテーブル・RLS（パスコード検証）作成SQL
- `tools/serve.mjs` … ローカル動作確認用サーバー
- `tools/build-roster.mjs` … 名簿差分チェック・不変ID採番・印刷用控えHTML生成
- `tools/merge-logs.mjs` … 終了後の操作ログ照合・重複排除・競合検出・台帳反映CSV生成
- `tools/test-all.mjs` … 自動テスト一式

---

## 1. まず手元で動かしてみる（30秒）

```bash
cd "/Users/takanorikoizumi/Documents/同窓会/受付"
node tools/serve.mjs
```

ブラウザで `http://localhost:4173/` を開き、**「架空名簿120件で試す」→「受付を開始する」** で即動作します。  
（Supabase未設定でも、完全オフライン単独モードで全機能を試せます）

---

## 2. Supabase のセットアップ（約3分・GitHubアカウント利用）

1. [Supabase](https://supabase.com/) に GitHub でログインし、新規プロジェクトを作成（リージョン: **Northeast Asia (Tokyo)** 推奨）。
2. 左メニュー **SQL Editor** を開き、[supabase/schema.sql](./supabase/schema.sql) の内容を貼り付けます。
3. SQL内の `'CHANGE_ME_REUNION74'` を**幹事専用の推測されにくいパスコード**に変更してから **Run** を押します。
4. **Project Settings → API** から以下の2つを控えます。
   - **Project URL**（`https://xxxx.supabase.co`）
   - **anon / publishable key**
5. PWA の起動画面「3. Supabase 同期設定」に URL・anon key・パスコードを入力し、**「接続テスト」** が緑（OK）になることを確認します。

> 氏名・電話・メール・振込・アレルギー情報は Supabase に一切送信されません。保存されるのは名簿版・受付ID・端末ID・操作番号・操作種別・時刻・担当のみです。

---

## 3. 実機（PC・iPad）へ HTTPS 配信・インストール

iPad Safari で確実にオフライン再起動（PWA化）させるため、**`app/` フォルダを HTTPS 公開**してください（例：GitHub Pages / Cloudflare Pages / Netlify。名簿JSON自体はアプリに同梱せず、各端末へ後から読み込む設計なので、公開リポジトリに名簿は含まれません）。

1. **PC（Chrome / Edge）**: 公開URLを開き、アドレスバー右端の「インストール」からアプリ化 → 名簿JSON読込 → `PC：A・B組` プリセット → Supabase設定。
2. **iPad（Safari）**: 公開URLを開き、共有ボタン → **「ホーム画面に追加」** → ホーム画面のアイコンから起動 → 名簿JSON読込 → `iPad：C・D組` プリセット → Supabase設定。
3. 本番前に必ず両端末を**機内モード**にして、アプリ再起動 → 受付 → Undo → 取消 → 控え書き出し（Files／ダウンロード）までテストしてください。

---

## 4. 名簿差分チェック〜確定名簿・印刷控え生成

1. 既存スプレッドシート2つを CSV 形式で書き出します（`form.csv` / `ledger.csv`）。
2. 差分チェック（自動統合しません）:
   ```bash
   node tools/build-roster.mjs diff --form form.csv --ledger ledger.csv --out dist/diff-report.md
   ```
3. 幹事が差分2件ずつを手動確認し、確定CSV（必須列: `クラス,氏名,ふりがな` / 任意列: `要確認,要確認メモ,台帳行番号`）を作ります。
4. 版を固定して端末読込JSON・非公開ID対応表・印刷用HTML一式を生成（フリーズ期限案: 前日22:00）:
   ```bash
   node tools/build-roster.mjs build --input finalized.csv --version v20270102-1 --outdir dist
   ```
   - `dist/roster-v20270102-1.json` → PC・iPadのPWAへ読み込む（同一版）
   - `dist/id-mapping-v20270102-1.private.csv` → 非公開で保管
   - `dist/printable-v20270102-1.html` → ブラウザで開いて A4 印刷（A・B組控え／C・D組控え／全クラス索引／当日要確認シート／先生到着記録）

※ テスト用サンプルの生成: `node tools/build-roster.mjs build --dummy --outdir dist-sample`

---

## 5. 当日終了後の照合・台帳反映・完全削除

1. PC・iPadそれぞれから **「控え保存（または管理→JSON保存）」** で操作記録を出力し、iPad分は AirDrop 等で PC へ集約。
2. 照合・検証スクリプトを実行:
   ```bash
   node tools/merge-logs.mjs \
     --roster dist/roster-v20270102-1.json \
     --logs pc.json,ipad.json \
     --paper paper.csv \
     --outdir dist-merge
   ```
3. `dist-merge/merge-report-*.md` で**競合・未知ID・取消ID・紙記録・版不一致**が問題ないことを確認。
4. 既存スプレッドシートをバックアップしてから、`dist-merge/ledger-update-*.csv` を使って「受付済み」「受付日時」「受付方法（手動）」のみ反映。
5. **完全削除チェックリスト**:
   - [ ] PC・iPadのPWA「管理・点検」→ `削除` と入力して端末データを完全削除
   - [ ] PCのダウンロードフォルダ・iPadのFilesアプリ・共有先・ゴミ箱／最近削除した項目のJSON/CSVを削除
   - [ ] Supabase SQL Editor で `truncate table public.checkin_events restart identity;` を実行
   - [ ] 紙の控え・要確認シート・先生記録を回収・廃棄

---

## テスト実行

```bash
node tools/test-all.mjs
```
