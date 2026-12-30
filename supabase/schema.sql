-- ============================================================
-- 第74期 20歳の集い｜幹事用オフライン受付 Supabase スキーマ
-- ------------------------------------------------------------
-- 使い方:
--   1. Supabase ダッシュボードで新規プロジェクトを作成（リージョン: Northeast Asia (Tokyo) 推奨）
--   2. SQL Editor を開き、下の「CHANGE_ME_REUNION74」を幹事専用の長いパスコードに変更してから実行
--   3. Project Settings > API から Project URL と anon (publishable) key を控え、
--      PWA の起動前設定画面に入力して「接続テスト」を実行
--
-- セキュリティ設計:
--   - 氏名・メール・電話・振込・アレルギー情報は一切保存しない
--   - 保存するのは名簿版・受付ID・端末ID・操作番号・操作種別・時刻・担当のみ（追記専用）
--   - RLS + x-event-secret ヘッダー検証で第三者の読み書きを防止
--   - anon ロールには SELECT / INSERT のみ許可（UPDATE / DELETE 禁止）
-- ============================================================

-- 1. イベント設定テーブル（パスコード保管・外部から直接読取不可）
create table if not exists public.event_config (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

alter table public.event_config enable row level security;

-- ※ 実行前に必ず 'CHANGE_ME_REUNION74' を推測されにくいパスコードに変更してください
insert into public.event_config (key, value)
values ('passcode', 'CHANGE_ME_REUNION74')
on conflict (key) do update
  set value = excluded.value,
      updated_at = now();

-- 2. ヘッダー検証関数（SECURITY DEFINER で event_config を参照）
create or replace function public.verify_event_secret()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.event_config
    where key = 'passcode'
      and value <> ''
      and value = coalesce(
        (current_setting('request.headers', true)::json ->> 'x-event-secret'),
        ''
      )
  );
$$;

revoke all on function public.verify_event_secret() from public;
grant execute on function public.verify_event_secret() to anon, authenticated;

-- 3. 受付操作ログテーブル（追記専用・冪等キー付き）
create table if not exists public.checkin_events (
  id bigint generated always as identity primary key,
  roster_version text not null,
  checkin_id text not null,
  device_id text not null,
  op_seq integer not null check (op_seq > 0),
  op_type text not null check (op_type in ('checkin', 'cancel', 'mode_switch')),
  mode text not null check (mode in ('online', 'offline')),
  client_time_jst text not null,
  operator_name text not null,
  note text not null default '',
  created_at timestamptz not null default now(),
  constraint uq_checkin_events_op unique (roster_version, device_id, op_seq)
);

create index if not exists idx_checkin_events_roster_id
  on public.checkin_events (roster_version, id);

alter table public.checkin_events enable row level security;

-- 既存ポリシーの再作成を安全に行う
drop policy if exists "reunion74_select_with_secret" on public.checkin_events;
drop policy if exists "reunion74_insert_with_secret" on public.checkin_events;

create policy "reunion74_select_with_secret"
  on public.checkin_events
  for select
  to anon, authenticated
  using (public.verify_event_secret());

create policy "reunion74_insert_with_secret"
  on public.checkin_events
  for insert
  to anon, authenticated
  with check (public.verify_event_secret());

-- 権限を明示的に SELECT / INSERT のみに制限（UPDATE / DELETE 禁止）
revoke all on table public.checkin_events from anon, authenticated;
grant select, insert on table public.checkin_events to anon, authenticated;
grant usage, select on sequence public.checkin_events_id_seq to anon, authenticated;

-- event_config は外部から直接アクセス不可
revoke all on table public.event_config from anon, authenticated;

-- ============================================================
-- 【イベント終了後・台帳照合完了後のデータ削除用 SQL】
-- 照合とバックアップが完了してから、SQL Editor で手動実行してください。
-- ------------------------------------------------------------
-- truncate table public.checkin_events restart identity;
-- -- またはテーブル・関数ごと完全削除する場合:
-- -- drop table if exists public.checkin_events;
-- -- drop function if exists public.verify_event_secret();
-- -- drop table if exists public.event_config;
-- ============================================================
