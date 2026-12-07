
SELECT pg_advisory_xact_lock(480200, 1);
CREATE TABLE IF NOT EXISTS chat_accounts (
  id text PRIMARY KEY, phone text UNIQUE, pending_phone text, phone_verified_at timestamptz,
  phone_callable boolean NOT NULL DEFAULT false, display_name text NOT NULL,
  avatar_key text, password_hash text, erp_user_id text UNIQUE,
  department_key text, department_name text,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','locked')),
  is_bot boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz
);
CREATE TABLE IF NOT EXISTS chat_sessions (
  id text PRIMARY KEY, account_id text NOT NULL REFERENCES chat_accounts(id) ON DELETE CASCADE,
  refresh_hash text NOT NULL, device_label text, expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS chat_sessions_account ON chat_sessions(account_id);
CREATE TABLE IF NOT EXISTS chat_push_subscriptions (
  endpoint text PRIMARY KEY, session_id text NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  p256dh text NOT NULL, auth text NOT NULL, lang text NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_push_session ON chat_push_subscriptions(session_id);
CREATE TABLE IF NOT EXISTS chat_used_refresh_tokens (
  refresh_hash text PRIMARY KEY, session_id text NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS chat_activation_codes (
  id text PRIMARY KEY, account_id text NOT NULL REFERENCES chat_accounts(id) ON DELETE CASCADE,
  code_hash text NOT NULL, purpose text NOT NULL CHECK (purpose IN ('activate','reset')),
  expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE INDEX IF NOT EXISTS chat_activation_account ON chat_activation_codes(account_id);
CREATE TABLE IF NOT EXISTS chat_conversations (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('direct', 'group', 'department')),
  title text, avatar_key text,
  department_key text UNIQUE,
  direct_key text UNIQUE,
  created_by text REFERENCES chat_accounts(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz,
  last_message jsonb,
  pinned_message_id text,
  max_seq bigint NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS chat_conversations_group_quota ON chat_conversations(created_by, created_at) WHERE kind='group';
CREATE TABLE IF NOT EXISTS chat_members (
  conversation_id text REFERENCES chat_conversations(id),
  user_id text REFERENCES chat_accounts(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz,
  last_read_seq bigint NOT NULL DEFAULT 0,
  muted_until timestamptz,
  pinned boolean NOT NULL DEFAULT false,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS chat_members_active_user ON chat_members(user_id) WHERE left_at IS NULL;
CREATE TABLE IF NOT EXISTS chat_messages (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES chat_conversations(id),
  seq bigint NOT NULL,
  sender_id text REFERENCES chat_accounts(id) ON DELETE SET NULL,
  sender_name text,
  kind text NOT NULL CHECK (kind IN ('text','system')),
  body text NOT NULL CHECK (char_length(body) <= 4000),
  reply_to_id text,
  erp_link jsonb, client_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz, recalled_at timestamptz,
  search tsvector NOT NULL DEFAULT ''::tsvector,
  UNIQUE (sender_id, client_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_conversation_seq ON chat_messages(conversation_id, seq DESC);
CREATE INDEX IF NOT EXISTS chat_messages_search ON chat_messages USING gin(search);
CREATE INDEX IF NOT EXISTS chat_messages_sender_time ON chat_messages(sender_id, created_at);
CREATE INDEX IF NOT EXISTS chat_messages_archive_time ON chat_messages(created_at);
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS meta jsonb;
ALTER TABLE chat_accounts ADD COLUMN IF NOT EXISTS lock_source text;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_markup jsonb;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS via_bot_id text REFERENCES chat_accounts(id) ON DELETE SET NULL;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS entities jsonb;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chat_messages'::regclass AND conname IN ('chat_messages_body_v2','chat_messages_body_v3')) THEN
    ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_body_check;
    ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_body_v2 CHECK (char_length(body) <= 4096);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS chat_bots (
  account_id text PRIMARY KEY REFERENCES chat_accounts(id) ON DELETE CASCADE,
  owner_id text REFERENCES chat_accounts(id) ON DELETE SET NULL,
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_]*bot$'),
  description text NOT NULL DEFAULT '',
  token_hash text NOT NULL,
  webhook_url text, webhook_secret_hash text, webhook_secret_encrypted text, last_error text,
  can_initiate boolean NOT NULL DEFAULT false, trusted_erp boolean NOT NULL DEFAULT false,
  privacy_mode boolean NOT NULL DEFAULT true,
  commands jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE TABLE IF NOT EXISTS chat_bot_peers (
  bot_id text NOT NULL REFERENCES chat_bots(account_id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES chat_accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (bot_id,user_id)
);
CREATE TABLE IF NOT EXISTS chat_bot_updates (
  update_id bigserial PRIMARY KEY, bot_id text NOT NULL REFERENCES chat_bots(account_id) ON DELETE CASCADE,
  payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz,
  attempts integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(), answered_at timestamptz
);
CREATE INDEX IF NOT EXISTS chat_bot_updates_pending ON chat_bot_updates(bot_id,update_id) WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS chat_bot_updates_age ON chat_bot_updates(created_at);
CREATE INDEX IF NOT EXISTS chat_bot_updates_callback
  ON chat_bot_updates(bot_id,(payload->'callback_query'->>'id')) WHERE payload ? 'callback_query';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chat_messages'::regclass AND conname IN ('chat_messages_kind_v2','chat_messages_kind_v3','chat_messages_kind_v4')) THEN
    ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_kind_check;
    ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_kind_v2 CHECK (kind IN ('text','system','call'));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS chat_calls (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES chat_conversations(id),
  started_by text NOT NULL REFERENCES chat_accounts(id),
  media text NOT NULL CHECK (media IN ('audio','video')),
  status text NOT NULL CHECK (status IN ('ringing','active','ended','missed','declined','busy','failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_calls_open ON chat_calls(conversation_id) WHERE status IN ('ringing','active');
CREATE INDEX IF NOT EXISTS chat_calls_history ON chat_calls(conversation_id, started_at DESC);
CREATE TABLE IF NOT EXISTS chat_call_participants (
  call_id text REFERENCES chat_calls(id) ON DELETE CASCADE,
  account_id text REFERENCES chat_accounts(id),
  joined_at timestamptz,
  left_at timestamptz,
  state text NOT NULL CHECK (state IN ('invited','joined','declined','busy','left')),
  device_id text,
  heartbeat_at timestamptz,
  audio boolean NOT NULL DEFAULT true,
  video boolean NOT NULL DEFAULT false,
  PRIMARY KEY (call_id, account_id)
);
CREATE INDEX IF NOT EXISTS chat_call_participants_account ON chat_call_participants(account_id, call_id);
CREATE TABLE IF NOT EXISTS chat_attachments (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES chat_conversations(id),
  message_id text,
  uploaded_by text REFERENCES chat_accounts(id) ON DELETE SET NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  s3_key text NOT NULL UNIQUE, file_name text NOT NULL,
  file_size bigint NOT NULL CHECK (file_size BETWEEN 0 AND 52428800),
  mime_type text NOT NULL, width integer, height integer,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS chat_attachments_message ON chat_attachments(message_id);
CREATE INDEX IF NOT EXISTS chat_attachments_cleanup ON chat_attachments(uploaded_at)
  WHERE revoked_at IS NULL AND message_id IS NULL;
CREATE INDEX IF NOT EXISTS chat_attachments_revoked ON chat_attachments(revoked_at)
  WHERE revoked_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS chat_archives (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES chat_conversations(id),
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  part integer NOT NULL DEFAULT 1,
  seq_from bigint NOT NULL, seq_to bigint NOT NULL,
  message_count integer NOT NULL,
  message_seqs bigint[] NOT NULL,
  s3_key text NOT NULL UNIQUE, byte_size bigint NOT NULL, sha256 text NOT NULL,
  message_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  client_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, month, part)
);
CREATE INDEX IF NOT EXISTS chat_archives_page ON chat_archives(conversation_id, seq_to DESC);
CREATE INDEX IF NOT EXISTS chat_archives_message_ids ON chat_archives USING gin(message_ids);
CREATE INDEX IF NOT EXISTS chat_archives_client_keys ON chat_archives USING gin(client_keys);
CREATE TABLE IF NOT EXISTS chat_settings (
  id text PRIMARY KEY CHECK (id = 'default'),
  archive_after_days integer NOT NULL DEFAULT 365 CHECK (archive_after_days > 0),
  push_preview boolean NOT NULL DEFAULT false,
  sms_otp_enabled boolean NOT NULL DEFAULT false
);
INSERT INTO chat_settings(id) VALUES ('default') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS chat_reactions (
  message_id text NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES chat_accounts(id) ON DELETE CASCADE,
  emoji text NOT NULL CHECK (octet_length(emoji) BETWEEN 1 AND 16),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(message_id,account_id)
);
CREATE TABLE IF NOT EXISTS chat_sticker_packs (
  id text PRIMARY KEY,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  cover_key text,
  created_by text REFERENCES chat_accounts(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  deleted_at timestamptz
);
CREATE TABLE IF NOT EXISTS chat_stickers (
  id text PRIMARY KEY,
  pack_id text NOT NULL REFERENCES chat_sticker_packs(id) ON DELETE CASCADE,
  s3_key text NOT NULL,
  emoji text NOT NULL,
  sort integer NOT NULL DEFAULT 0,
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS chat_stickers_pack ON chat_stickers(pack_id,sort,id);
CREATE TABLE IF NOT EXISTS chat_user_sticker_packs (
  account_id text NOT NULL REFERENCES chat_accounts(id) ON DELETE CASCADE,
  pack_id text NOT NULL REFERENCES chat_sticker_packs(id) ON DELETE CASCADE,
  sort integer NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id,pack_id)
);
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS sticker_id text REFERENCES chat_stickers(id);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chat_messages'::regclass AND conname IN ('chat_messages_kind_v3','chat_messages_kind_v4')) THEN
    ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_kind_v2;
    ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_kind_v3 CHECK (kind IN ('text','system','call','sticker'));
  END IF;
END $$;
ALTER TABLE chat_settings ADD COLUMN IF NOT EXISTS gif_search_enabled boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chat_messages'::regclass AND conname='chat_messages_kind_v4') THEN
    ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_kind_v3;
    ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_kind_v4 CHECK (kind IN ('text','system','call','sticker','voice','poll'));
    ALTER TABLE chat_conversations DROP CONSTRAINT IF EXISTS chat_conversations_kind_check;
    ALTER TABLE chat_conversations ADD CONSTRAINT chat_conversations_kind_check CHECK (kind IN ('direct','group','department','channel','saved'));
    ALTER TABLE chat_attachments DROP CONSTRAINT IF EXISTS chat_attachments_s3_key_key;
  END IF;
END $$;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS forwarded_from jsonb,
  ADD COLUMN IF NOT EXISTS mentions text[] NOT NULL DEFAULT '{}';
ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marked_unread boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS draft text NOT NULL DEFAULT '' CHECK (char_length(draft)<=4096);
ALTER TABLE chat_accounts ADD COLUMN IF NOT EXISTS privacy jsonb NOT NULL DEFAULT '{}';
ALTER TABLE chat_settings ADD COLUMN IF NOT EXISTS link_preview_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE chat_attachments ADD COLUMN IF NOT EXISTS voice_duration double precision;
CREATE INDEX IF NOT EXISTS chat_attachments_storage_key ON chat_attachments(s3_key);
CREATE UNIQUE INDEX IF NOT EXISTS chat_saved_owner ON chat_conversations(created_by) WHERE kind='saved';
CREATE INDEX IF NOT EXISTS chat_messages_mentions ON chat_messages USING gin(mentions);
CREATE TABLE IF NOT EXISTS chat_pins (
  conversation_id text REFERENCES chat_conversations(id) ON DELETE CASCADE,
  message_id text, pinned_by text REFERENCES chat_accounts(id) ON DELETE SET NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(conversation_id,message_id)
);
INSERT INTO chat_pins(conversation_id,message_id,pinned_by)
  SELECT id,pinned_message_id,created_by FROM chat_conversations WHERE pinned_message_id IS NOT NULL
  ON CONFLICT DO NOTHING;
UPDATE chat_conversations SET pinned_message_id=NULL WHERE pinned_message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS chat_hidden_messages (
  account_id text REFERENCES chat_accounts(id) ON DELETE CASCADE,
  message_id text, PRIMARY KEY(account_id,message_id)
);
CREATE TABLE IF NOT EXISTS chat_polls (
  message_id text PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
  question text NOT NULL, options jsonb NOT NULL, anonymous boolean NOT NULL,
  multiple boolean NOT NULL, closed_at timestamptz
);
CREATE TABLE IF NOT EXISTS chat_poll_votes (
  message_id text REFERENCES chat_polls(message_id) ON DELETE CASCADE,
  account_id text REFERENCES chat_accounts(id) ON DELETE CASCADE,
  option_index integer, PRIMARY KEY(message_id,account_id,option_index)
);
CREATE TABLE IF NOT EXISTS chat_blocks (
  account_id text REFERENCES chat_accounts(id) ON DELETE CASCADE,
  blocked_id text REFERENCES chat_accounts(id) ON DELETE CASCADE,
  PRIMARY KEY(account_id,blocked_id)
);
CREATE TABLE IF NOT EXISTS chat_link_previews (
  url_hash text PRIMARY KEY, preview jsonb NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE chat_settings ADD COLUMN IF NOT EXISTS ip_policy jsonb NOT NULL DEFAULT '[]';
ALTER TABLE chat_settings ADD COLUMN IF NOT EXISTS device_approval boolean NOT NULL DEFAULT false;
ALTER TABLE chat_settings ADD COLUMN IF NOT EXISTS idle_lock_minutes integer NOT NULL DEFAULT 0;
ALTER TABLE chat_accounts ADD COLUMN IF NOT EXISTS idle_lock_minutes integer NOT NULL DEFAULT 0;
ALTER TABLE chat_accounts ADD COLUMN IF NOT EXISTS profile_source text NOT NULL DEFAULT 'chat',
  ADD COLUMN IF NOT EXISTS job_title text,
  ADD COLUMN IF NOT EXISTS erp_avatar_version text;
UPDATE chat_accounts SET profile_source=CASE WHEN erp_user_id IS NULL THEN 'chat' ELSE 'erp' END
WHERE profile_source IS DISTINCT FROM CASE WHEN erp_user_id IS NULL THEN 'chat' ELSE 'erp' END;
CREATE TABLE IF NOT EXISTS chat_trusted_devices (
  id text PRIMARY KEY, account_id text NOT NULL REFERENCES chat_accounts(id) ON DELETE CASCADE,
  device_hash text NOT NULL, status text NOT NULL CHECK (status IN ('pending','trusted','revoked')),
  device_label text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(account_id,device_hash)
);
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS device_id text REFERENCES chat_trusted_devices(id) ON DELETE SET NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS locked_at timestamptz;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS erp_login boolean NOT NULL DEFAULT false;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS verified_at timestamptz;
CREATE TABLE IF NOT EXISTS chat_passkeys (
  id text PRIMARY KEY, account_id text NOT NULL REFERENCES chat_accounts(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE, public_key bytea NOT NULL, sign_count bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS chat_passkey_challenges (
  id text PRIMARY KEY, purpose text NOT NULL, session_id text REFERENCES chat_sessions(id) ON DELETE CASCADE,
  challenge text NOT NULL, expires_at timestamptz NOT NULL DEFAULT now()+interval '5 minutes'
);
CREATE TABLE IF NOT EXISTS chat_auth_events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  account_id text REFERENCES chat_accounts(id) ON DELETE SET NULL,
  event text NOT NULL, ip text, device_label text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_auth_events_account_idx ON chat_auth_events(account_id,id DESC);
CREATE INDEX IF NOT EXISTS chat_auth_events_login_ip_idx ON chat_auth_events(account_id,ip) WHERE event='login_success';
CREATE INDEX IF NOT EXISTS chat_auth_events_created_idx ON chat_auth_events(created_at);
ALTER TABLE chat_bot_updates ADD COLUMN IF NOT EXISTS answer_text text;
ALTER TABLE chat_bot_updates ADD COLUMN IF NOT EXISTS answer_alert boolean;
CREATE INDEX IF NOT EXISTS chat_bot_callback_id_idx ON chat_bot_updates ((payload->'callback_query'->>'id'))
  WHERE answered_at IS NOT NULL;

CREATE OR REPLACE FUNCTION chat_fold(value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT translate(lower(normalize(value)),
    'àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴĐ',
    'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyydaaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd')
$$;

CREATE OR REPLACE FUNCTION chat_search_vector(body text, names text) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT to_tsvector('simple', regexp_replace(chat_fold(coalesce(body, '') || ' ' || coalesce(names, '')), '[^[:alnum:]]+', ' ', 'g'))
$$;

CREATE OR REPLACE FUNCTION chat_search_files(message text) RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT string_agg(file_name, ' ') FROM chat_attachments
  WHERE message_id = message AND revoked_at IS NULL
$$;

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS search_v smallint NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS chat_messages_search_backfill ON chat_messages(id) WHERE search_v < 2;

CREATE OR REPLACE FUNCTION chat_prefix_query(words text[]) RETURNS tsquery
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT to_tsquery('simple', string_agg(quote_literal(word) || ':*', ' & '))
  FROM unnest(words) AS word
$$;

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS has_link boolean NOT NULL DEFAULT false;
ALTER TABLE chat_archives ADD COLUMN IF NOT EXISTS enc_v smallint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS chat_messages_encrypt_backfill ON chat_messages(id) WHERE search_v < 3;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chat_messages'::regclass AND conname='chat_messages_body_v3') THEN
    ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_body_v2;
    ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_body_v3 CHECK (
      CASE WHEN search_v >= 3 THEN body LIKE 'enc:v%:%' AND char_length(body) <= 22000
           ELSE char_length(body) <= 4096 END);
  END IF;
END $$;
