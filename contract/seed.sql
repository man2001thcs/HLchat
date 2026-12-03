-- R1 runs before ERP OAuth exists on Rust. Seed the first Admin's activation
-- and department, then activate the account and create other users via HTTP.
-- The API cannot import a historical gzip archive or backdate a live message.
WITH account AS (
  INSERT INTO chat_accounts(id, phone, display_name, role, department_key, department_name)
  VALUES ($1, $2, 'Archive fixture', 'admin', 'contract', 'Contract department') RETURNING id
), activation AS (
  INSERT INTO chat_activation_codes(id, account_id, code_hash, purpose, expires_at)
  SELECT $10, id, $11, 'activate', now() + interval '1 hour' FROM account
), department AS (
  INSERT INTO chat_conversations(id, kind, title, department_key)
  VALUES ($12, 'department', 'Contract department', 'contract') RETURNING id
), department_membership AS (
  INSERT INTO chat_members(conversation_id, user_id)
  SELECT department.id, account.id FROM department CROSS JOIN account
), conversation AS (
  INSERT INTO chat_conversations(id, kind, title, created_by, max_seq)
  SELECT $3, 'group', 'Archive fixture', id, 2 FROM account RETURNING id, created_by
), membership AS (
  INSERT INTO chat_members(conversation_id, user_id, role)
  SELECT id, created_by, 'admin' FROM conversation
), live AS (
  INSERT INTO chat_messages(id, conversation_id, seq, sender_id, sender_name, kind, body, created_at)
  SELECT $4, id, 2, created_by, 'Archive fixture', 'text', 'Expired edit fixture', now() - interval '16 minutes'
  FROM conversation
)
INSERT INTO chat_archives(id, conversation_id, month, seq_from, seq_to, message_count, message_seqs,
  s3_key, byte_size, sha256, message_ids)
SELECT $5, id, '2024-01', 1, 1, 1, ARRAY[1]::bigint[], $6, $7, $8, jsonb_build_array($9::text)
FROM conversation;
