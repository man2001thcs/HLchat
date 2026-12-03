SELECT to_jsonb(result) FROM (
SELECT c.id,c.kind,c.title,c.department_key,c.created_by,c.created_at,
    c.last_message_at,c.max_seq::text AS max_seq,
    CASE WHEN NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=c.last_message->>'id') THEN c.last_message END AS last_message,
    ARRAY(SELECT p.message_id FROM chat_pins p WHERE p.conversation_id=c.id AND NOT EXISTS(
      SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=p.message_id)
      ORDER BY p.pinned_at DESC,p.message_id) AS pinned_message_ids,
    (SELECT p.message_id FROM chat_pins p WHERE p.conversation_id=c.id AND NOT EXISTS(
      SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=p.message_id)
      ORDER BY p.pinned_at DESC,p.message_id LIMIT 1) AS pinned_message_id,
    me.role,me.pinned,me.muted_until,me.archived,me.marked_unread,me.draft,
    viewer.privacy->'push_preview'='true'::jsonb AS push_preview,
    (SELECT count(*)::int FROM chat_messages m WHERE m.conversation_id=c.id AND m.seq>me.last_read_seq
      AND m.recalled_at IS NULL AND $1=ANY(m.mentions) AND NOT EXISTS(
        SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=m.id)) AS mention_count,
    me.last_read_seq::text AS last_read_seq,(c.max_seq-me.last_read_seq)::text AS unread_count,
    (SELECT a.id FROM chat_attachments a WHERE a.s3_key=c.avatar_key AND a.conversation_id=c.id
      AND a.message_id IS NULL AND a.revoked_at IS NULL) AS avatar_attachment_id,
    peers.member_count,peers.call_member_count,peers.members,peers.read_count,
    CASE WHEN c.kind='direct' AND peers.member_count=2 THEN peers.callable_phone END AS callable_phone
    FROM chat_members me JOIN chat_conversations c ON c.id=me.conversation_id
    JOIN chat_accounts viewer ON viewer.id=me.user_id
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS member_count,
        count(*) FILTER (WHERE NOT u.is_bot)::int AS call_member_count,
        max(u.phone) FILTER (WHERE u.id<>$1 AND NOT u.is_bot AND u.status='active'
          AND NOT EXISTS(SELECT 1 FROM chat_blocks b WHERE (b.account_id=$1 AND b.blocked_id=u.id) OR (b.account_id=u.id AND b.blocked_id=$1)) AND COALESCE(u.privacy->>'calls','everyone')<>'nobody'
          AND u.phone_callable AND u.privacy->'show_phone'='true'::jsonb AND u.phone_verified_at IS NOT NULL AND u.phone ~ '^[+][1-9][0-9]{1,14}$') AS callable_phone,
        COALESCE(jsonb_agg(jsonb_build_object('id',u.id,'name',u.display_name,'role',cm.role,
          'avatar',u.avatar_key,'is_bot',u.is_bot,'retired',u.status='locked') ORDER BY u.display_name),'[]'::jsonb) AS members,
        count(*) FILTER (WHERE cm.last_read_seq>=c.max_seq AND cm.user_id<>$1)::int AS read_count
      FROM chat_members cm JOIN chat_accounts u ON u.id=cm.user_id
      WHERE cm.conversation_id=c.id AND cm.left_at IS NULL
    ) peers
    WHERE me.user_id=$1 AND me.left_at IS NULL AND EXISTS(SELECT 1 FROM chat_accounts a WHERE a.id=me.user_id AND a.status='active' AND (c.kind<>'department' OR a.department_key=c.department_key)) ORDER BY (c.kind='saved') DESC,me.pinned DESC,COALESCE(c.last_message_at,c.created_at) DESC
) result
