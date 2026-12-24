import { createClient } from '@supabase/supabase-js';

function cleanEnv(val) {
  return String(val || '').trim().replace(/^['"]|['"]$/g, '');
}

function getServerSupabaseKey() {
  return cleanEnv(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function isPublishableOrAnonKey(key) {
  if (!key) return false;
  if (key.startsWith('sb_publishable_')) return true;
  if (key.startsWith('eyJ')) {
    try {
      const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
      return payload?.role === 'anon';
    } catch {}
  }
  return false;
}

function createServerSupabase(supabaseUrl, serverKey, userBearerToken = null) {
  const opts = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: (url, init = {}) => {
        const headers = new Headers(init.headers || {});
        const auth = headers.get('Authorization') || headers.get('authorization') || '';
        // Strip non-JWT `Bearer sb_...` headers added by older supabase-js versions
        // so Supabase's API Gateway translates `apikey: sb_secret_...` cleanly.
        if (serverKey.startsWith('sb_') && auth === `Bearer ${serverKey}`) {
          headers.delete('Authorization');
          headers.delete('authorization');
        }
        if (userBearerToken && (!auth || auth === `Bearer ${serverKey}`)) {
          headers.set('Authorization', `Bearer ${userBearerToken}`);
        }
        headers.set('apikey', serverKey);
        return fetch(url, { ...init, headers });
      },
    },
  };
  return createClient(supabaseUrl, serverKey, opts);
}

async function findUserByEmailFast(adminClient, userClient, targetEmail) {
  // 1. Fast indexed lookup in public.profiles (tries adminClient, then userClient as authenticated)
  for (const client of [adminClient, userClient].filter(Boolean)) {
    try {
      const { data: prof, error: profErr } = await client
        .from('profiles')
        .select('id, email, display_name, avatar_url')
        .ilike('email', targetEmail)
        .maybeSingle();
      if (!profErr && prof?.id) {
        return {
          id: prof.id,
          email: prof.email.toLowerCase(),
          user_metadata: {
            full_name: prof.display_name || prof.email.split('@')[0],
            avatar_url: prof.avatar_url || '',
          },
        };
      }
    } catch {}
  }

  // 2. Fallback: Paginated Supabase Auth Admin scan (requires secret / service_role key)
  if (isPublishableOrAnonKey(getServerSupabaseKey())) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY in Vercel is set to a publishable/anon key instead of your secret/service_role key. Run supabase-setup.sql in Supabase SQL Editor (or paste your Secret key in Vercel).'
    );
  }

  let page = 1;
  const perPage = 1000;
  while (page <= 50) {
    const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage });
    if (error) {
      if (/valid bearer token|not allowed|unauthorized/i.test(error.message || '')) {
        throw new Error(
          'Vercel SUPABASE_SERVICE_ROLE_KEY is not a valid secret/service_role key. Run supabase-setup.sql in Supabase SQL Editor or update SUPABASE_SERVICE_ROLE_KEY in Vercel.'
        );
      }
      throw error;
    }
    const users = data?.users || [];
    const found = users.find((u) => (u.email || '').toLowerCase() === targetEmail);
    if (found) return found;
    if (users.length < perPage) break;
    page++;
  }
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const supabaseUrl = cleanEnv(process.env.SUPABASE_URL);
  const serviceKey = getServerSupabaseKey();
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({
      error: 'Server is missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in Vercel Environment Variables.',
    });
  }

  const authHeader = String(req.headers.authorization || req.headers.Authorization || '').trim();
  const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ error: 'Missing or malformed Authorization Bearer token' });
  }

  const supabase = createServerSupabase(supabaseUrl, serviceKey);
  const userSupabase = createServerSupabase(supabaseUrl, serviceKey, token);
  const db = isPublishableOrAnonKey(serviceKey) ? userSupabase : supabase;

  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) {
    return res.status(401).json({ error: 'Invalid or expired session token. Please sign in again.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const action = String(req.query.action || body.action || '').trim();
    const myEmail = (user.email || '').toLowerCase();
    const myName = user.user_metadata?.full_name || myEmail.split('@')[0];

    async function ensureMember(threadId) {
      const { data: thread, error } = await db
        .from('chat_threads')
        .select('*')
        .eq('id', threadId)
        .maybeSingle();
      if (error || !thread) return { ok: false, status: 404, error: 'Chat thread not found' };
      const members = (thread.members || []).map((m) => String(m).toLowerCase());
      if (!members.includes(myEmail)) {
        return { ok: false, status: 403, error: 'Forbidden: you are not a member of this chat' };
      }
      return { ok: true, thread };
    }

    if (action === 'create_dm' && req.method === 'POST') {
      const targetEmail = String(body.target_email || '').trim().toLowerCase();
      if (!targetEmail || !targetEmail.includes('@')) {
        return res.status(400).json({ error: 'Please provide a valid target_email' });
      }
      if (targetEmail === myEmail) {
        return res.status(400).json({ error: 'You cannot start a DM with yourself' });
      }

      // Fast path 0: Call Postgres SECURITY DEFINER RPC using the caller's verified JWT
      try {
        const { data: rpcRes, error: rpcErr } = await userSupabase.rpc('create_or_get_dm', {
          p_target_email: targetEmail,
        });
        if (!rpcErr && rpcRes && typeof rpcRes === 'object') {
          if (rpcRes.user_not_found) {
            return res.status(404).json({
              error: 'User does not exist',
              userNotFound: true,
              target_email: targetEmail,
            });
          }
          if (rpcRes.ok && rpcRes.thread) {
            return res.status(200).json({
              thread: rpcRes.thread,
              targetUser: rpcRes.target_user,
            });
          }
        }
      } catch {}

      const targetUser = await findUserByEmailFast(supabase, userSupabase, targetEmail);
      if (!targetUser) {
        return res.status(404).json({
          error: 'User does not exist',
          userNotFound: true,
          target_email: targetEmail,
        });
      }

      const targetDisplayName = targetUser.user_metadata?.full_name || targetEmail.split('@')[0];
      const fullMembers = [myEmail, targetEmail].sort();
      const dmKey = `dm:${fullMembers.join('|')}`;

      const { data: existing } = await db
        .from('chat_threads')
        .select('*')
        .eq('dm_key', dmKey)
        .maybeSingle();

      if (existing) {
        const currentMembers = (existing.members || []).map((e) => String(e).toLowerCase());
        let updatedThread = existing;
        if (!currentMembers.includes(myEmail) || !currentMembers.includes(targetEmail)) {
          const restored = [...new Set([...currentMembers, ...fullMembers])].sort();
          const { data: saved } = await db
            .from('chat_threads')
            .update({ members: restored })
            .eq('id', existing.id)
            .select()
            .single();
          if (saved) updatedThread = saved;
        }
        return res.status(200).json({
          thread: updatedThread,
          targetUser: {
            id: targetUser.id,
            email: targetEmail,
            name: targetDisplayName,
            avatar_url: targetUser.user_metadata?.avatar_url || '',
          },
        });
      }

      const { data: created, error: createErr } = await db
        .from('chat_threads')
        .insert({
          dm_key: dmKey,
          name: targetDisplayName,
          type: 'dm',
          members: fullMembers,
        })
        .select()
        .single();

      if (createErr) {
        const { data: retryExisting } = await db
          .from('chat_threads')
          .select('*')
          .eq('dm_key', dmKey)
          .maybeSingle();
        if (retryExisting) {
          return res.status(200).json({
            thread: retryExisting,
            targetUser: { id: targetUser.id, email: targetEmail, name: targetDisplayName },
          });
        }
        return res.status(500).json({ error: createErr.message });
      }

      return res.status(201).json({
        thread: created,
        targetUser: {
          id: targetUser.id,
          email: targetEmail,
          name: targetDisplayName,
          avatar_url: targetUser.user_metadata?.avatar_url || '',
        },
      });
    }

    if (action === 'create_group' && req.method === 'POST') {
      const name = String(body.name || '').trim().slice(0, 100);
      if (!name) return res.status(400).json({ error: 'Please enter a chat name' });
      const extraEmails = Array.isArray(body.members)
        ? body.members.map((e) => String(e).trim().toLowerCase()).filter((e) => e.includes('@'))
        : [];
      const members = [...new Set([myEmail, ...extraEmails])];

      const { data: created, error: createErr } = await db
        .from('chat_threads')
        .insert({
          name,
          type: body.type === 'dm' ? 'dm' : 'group',
          members,
        })
        .select()
        .single();

      if (createErr) return res.status(500).json({ error: createErr.message });
      return res.status(201).json({ thread: created });
    }

    if (action === 'list_threads') {
      const { data, error } = await db
        .from('chat_threads')
        .select('*')
        .contains('members', [myEmail])
        .order('created_at', { ascending: false });

      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ threads: data || [] });
    }

    if (action === 'list_messages') {
      const threadId = String(req.query.thread_id || body.thread_id || '').trim();
      if (!threadId) return res.status(400).json({ error: 'Missing thread_id' });

      const check = await ensureMember(threadId);
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const { data, error } = await db
        .from('chat_messages')
        .select('*')
        .eq('thread_id', threadId)
        .order('created_at', { ascending: true });

      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ messages: data || [] });
    }

    if (action === 'send_message' && req.method === 'POST') {
      const { id, thread_id, text, file_data } = body;
      if (!thread_id || (!text && !file_data)) {
        return res.status(400).json({ error: 'Missing thread_id or message content' });
      }

      const check = await ensureMember(String(thread_id).trim());
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const insertPayload = {
        thread_id,
        sender_id: user.id,
        sender_email: myEmail,
        sender_name: myName,
        text: String(text || '').slice(0, 4000),
        file_data: file_data || null,
        reactions: {},
      };
      if (id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id))) {
        insertPayload.id = String(id);
      }

      const { data, error } = await db
        .from('chat_messages')
        .insert(insertPayload)
        .select()
        .single();

      if (error) return res.status(500).json({ error: error.message });
      return res.status(201).json({ message: data });
    }

    if (action === 'edit_message' && req.method === 'POST') {
      const { thread_id, message_id, text } = body;
      const cleanText = String(text || '').trim().slice(0, 4000);
      if (!thread_id || !message_id || !cleanText) {
        return res.status(400).json({ error: 'Missing thread_id, message_id, or text' });
      }
      const check = await ensureMember(String(thread_id).trim());
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const { data: msgRow } = await db
        .from('chat_messages')
        .select('id, sender_id, sender_email, reactions')
        .eq('id', message_id)
        .eq('thread_id', thread_id)
        .maybeSingle();

      if (!msgRow) return res.status(404).json({ error: 'Message not found' });
      const isAuthor =
        (msgRow.sender_id && msgRow.sender_id === user.id) ||
        (msgRow.sender_email || '').toLowerCase() === myEmail;
      if (!isAuthor) {
        return res.status(403).json({ error: 'Forbidden: you can only edit your own messages' });
      }

      const nextReactions = { ...(msgRow.reactions || {}), _edited: true };
      const { data: updated, error: updErr } = await db
        .from('chat_messages')
        .update({ text: cleanText, reactions: nextReactions })
        .eq('id', message_id)
        .select()
        .single();

      if (updErr) return res.status(500).json({ error: updErr.message });
      return res.status(200).json({ ok: true, message: updated });
    }

    if (action === 'toggle_reaction' && req.method === 'POST') {
      const { thread_id, message_id, emoji } = body;
      const cleanEmoji = String(emoji || '').trim().slice(0, 12);
      if (!thread_id || !message_id || !cleanEmoji || cleanEmoji === '_edited') {
        return res.status(400).json({ error: 'Invalid reaction parameters' });
      }
      const check = await ensureMember(String(thread_id).trim());
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const { data: msgRow } = await db
        .from('chat_messages')
        .select('id, reactions')
        .eq('id', message_id)
        .eq('thread_id', thread_id)
        .maybeSingle();

      if (!msgRow) return res.status(404).json({ error: 'Message not found' });
      const reactions = { ...(msgRow.reactions || {}) };
      reactions[cleanEmoji] = (Number(reactions[cleanEmoji]) || 0) + 1;

      const { data: updated, error: updErr } = await supabase
        .from('chat_messages')
        .update({ reactions })
        .eq('id', message_id)
        .select()
        .single();

      if (updErr) return res.status(500).json({ error: updErr.message });
      return res.status(200).json({ ok: true, message: updated });
    }

    if (action === 'pin_message' && req.method === 'POST') {
      const { thread_id, message_id } = body;
      if (!thread_id) return res.status(400).json({ error: 'Missing thread_id' });
      const check = await ensureMember(String(thread_id).trim());
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const pinVal = message_id && /^[0-9a-f-]{36}$/i.test(String(message_id)) ? String(message_id) : null;
      const { data: updated, error: updErr } = await db
        .from('chat_threads')
        .update({ pinned_message_id: pinVal })
        .eq('id', thread_id)
        .select()
        .single();

      if (updErr) return res.status(500).json({ error: updErr.message });
      return res.status(200).json({ ok: true, thread: updated });
    }

    if (action === 'delete_message' && req.method === 'POST') {
      const { thread_id, message_id } = body;
      if (!thread_id || !message_id) {
        return res.status(400).json({ error: 'Missing thread_id or message_id' });
      }
      const check = await ensureMember(String(thread_id).trim());
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const { data: msgRow } = await db
        .from('chat_messages')
        .select('id, sender_id, sender_email')
        .eq('id', message_id)
        .eq('thread_id', thread_id)
        .maybeSingle();

      if (!msgRow) return res.status(404).json({ error: 'Message not found' });
      const isAuthor =
        (msgRow.sender_id && msgRow.sender_id === user.id) ||
        (msgRow.sender_email || '').toLowerCase() === myEmail;
      if (!isAuthor) {
        return res.status(403).json({ error: 'Forbidden: you can only delete your own messages' });
      }

      const { error } = await db
        .from('chat_messages')
        .delete()
        .eq('id', message_id)
        .eq('thread_id', thread_id);

      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ ok: true, deleted_message_id: message_id });
    }

    if (action === 'delete_thread' && req.method === 'POST') {
      const threadId = String(body.thread_id || req.query.thread_id || '').trim();
      if (!threadId) return res.status(400).json({ error: 'Missing thread_id' });

      try {
        const { data: rpcLeave, error: rpcLeaveErr } = await userSupabase.rpc('leave_chat_thread', {
          p_thread_id: threadId,
        });
        if (!rpcLeaveErr && rpcLeave?.ok) {
          return res.status(200).json(rpcLeave);
        }
      } catch {}

      const check = await ensureMember(threadId);
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const remaining = (check.thread.members || [])
        .map((m) => String(m).toLowerCase())
        .filter((m) => m !== myEmail);

      if (remaining.length > 0) {
        const { error: updErr } = await supabase
          .from('chat_threads')
          .update({ members: remaining })
          .eq('id', threadId);
        if (updErr) return res.status(500).json({ error: updErr.message });
        return res.status(200).json({ ok: true, left_thread_id: threadId });
      }

      await supabase.from('chat_messages').delete().eq('thread_id', threadId);
      const { error: thrErr } = await supabase
        .from('chat_threads')
        .delete()
        .eq('id', threadId);

      if (thrErr) return res.status(500).json({ error: thrErr.message });
      return res.status(200).json({ ok: true, deleted_thread_id: threadId });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('api/chats error:', err);
    return res.status(500).json({ error: err?.message || 'Internal chat error' });
  }
}
