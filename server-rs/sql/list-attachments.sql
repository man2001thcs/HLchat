WITH entries AS (
    SELECT a.id, a.file_name AS name, a.file_size AS size, a.mime_type AS mime,
           a.uploaded_at AS created_at, a.message_id,
           CASE WHEN split_part(a.mime_type, '/', 1) IN ('image', 'video') THEN 'media' ELSE 'file' END AS kind,
           NULL::text AS url
    FROM chat_attachments a
    WHERE a.conversation_id = $1 AND a.message_id IS NOT NULL AND a.revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM chat_hidden_messages h WHERE h.account_id = $2 AND h.message_id = a.message_id)
)
SELECT to_jsonb(e) FROM entries e
WHERE ($3 = 'all' OR kind = $3)
  AND ($4::text IS NULL OR (created_at, id COLLATE "C") < ($4::text::timestamptz, $5::text))
ORDER BY created_at DESC, id COLLATE "C" DESC
