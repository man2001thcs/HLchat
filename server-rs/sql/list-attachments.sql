WITH visible AS (
    SELECT id, body, created_at FROM chat_messages m
    WHERE conversation_id = $1 AND recalled_at IS NULL
      AND kind NOT IN ('system', 'call') AND btrim(body) <> ''
      AND ($3 IN ('all', 'link', 'note'))
      AND ($5::text IS NULL OR created_at <= ($5::text)::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM chat_hidden_messages h WHERE h.account_id = $2 AND h.message_id = m.id)
), entries AS (
    SELECT a.id, a.file_name AS name, a.file_size AS size, a.mime_type AS mime,
           a.uploaded_at AS created_at, a.message_id,
           CASE WHEN split_part(a.mime_type, '/', 1) IN ('image', 'video') THEN 'media' ELSE 'file' END AS kind,
           NULL::text AS url
    FROM chat_attachments a
    WHERE a.conversation_id = $1 AND a.message_id IS NOT NULL AND a.revoked_at IS NULL
      AND $3 IN ('all', 'media', 'file')
      AND ($5 IS NULL OR a.uploaded_at <= ($5::text)::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM chat_hidden_messages h WHERE h.account_id = $2 AND h.message_id = a.message_id)
    UNION ALL
    SELECT m.id || ':link:' || link.ordinality, link.url, NULL, NULL, m.created_at, m.id, 'link', link.url
    FROM visible m
    CROSS JOIN LATERAL (
        SELECT rtrim(parts[1], '.,;:!?)]}') AS url, ordinality
        FROM regexp_matches(m.body, $re$(https?://[^[:space:]<>"']+)$re$, 'gi') WITH ORDINALITY AS r(parts, ordinality)
    ) link
    WHERE $3 IN ('all', 'link') AND length(link.url) > length(split_part(link.url, '://', 1)) + 3
    UNION ALL
    SELECT m.id || ':note', m.body, NULL, NULL, m.created_at, m.id, 'note', NULL
    FROM visible m
    WHERE $3 IN ('all', 'note') AND m.body !~* $re$https?://[^[:space:]<>"']+$re$
      AND NOT EXISTS (SELECT 1 FROM chat_attachments a WHERE a.message_id = m.id AND a.revoked_at IS NULL)
)
SELECT to_jsonb(e) FROM entries e
WHERE ($3 = 'all' OR kind = $3)
  AND ($4 = '' OR strpos(lower(name), lower($4)) > 0)
  AND ($5 IS NULL OR (created_at, id COLLATE "C") < (($5::text)::timestamptz, $6::text))
ORDER BY created_at DESC, id COLLATE "C" DESC
LIMIT $7
