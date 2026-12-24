import { createClient } from '@supabase/supabase-js';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Missing Supabase environment variables on server' });
  }

  // Strict Bearer token extraction & verification
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const match = /^Bearer\s+([A-Za-z0-9\-_.]+)$/.exec(authHeader.trim());
  const token = match ? match[1] : null;
  if (!token) {
    return res.status(401).json({ error: 'Missing or malformed Authorization Bearer token' });
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) {
    return res.status(401).json({ error: 'Invalid or expired session token. Please sign in again.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const action = String(req.query.action || body.action || '').trim();
    const myEmail = (user.email || '').toLowerCase();
    const myName = user.user_metadata?.full_name || myEmail.split('@')[0];

    // Helper: confirm signed-in user belongs to the target thread
    async function ensureMember(threadId) {
      const { data: thread, error } = await supabase
        .from('chat_threads')
        .select('id, members')
        .eq('id', threadId)
        .maybeSingle();
      if (error || !thread) return { ok: false, status: 404, error: 'Chat thread not found' };
      const members = (thread.members || []).map((m) => String(m).toLowerCase());
      if (!members.includes(myEmail)) {
        return { ok: false, status: 403, error: 'Forbidden: you are not a member of this chat' };
      }
      return { ok: true, thread };
    }

    // 1. Create or return an existing 1:1 DM thread between two registered users
    if (action === 'create_dm' && req.method === 'POST') {
      const targetEmail = String(body.target_email || '').trim().toLowerCase();
      if (!targetEmail || !targetEmail.includes('@')) {
        return res.status(400).json({ error: 'Please provide a valid target_email' });
      }
      if (targetEmail === myEmail) {
        return res.status(400).json({ error: 'You cannot start a DM with yourself' });
      }

      const { data: usersData, error: listErr } = await supabase.auth.admin.listUsers();
      if (listErr) return res.status(500).json({ error: listErr.message });

      const targetUser = (usersData?.users || []).find(
        (u) => (u.email || '').toLowerCase() === targetEmail
      );
      if (!targetUser) {
        return res.status(404).json({
          error: 'User does not exist',
          userNotFound: true,
          target_email: targetEmail,
        });
      }

      const members = [myEmail, targetEmail].sort();
      const dmKey = `dm:${members.join('|')}`;

      const { data: existing } = await supabase
        .from('chat_threads')
        .select('*')
        .eq('dm_key', dmKey)
        .maybeSingle();

      if (existing) {
        return res.status(200).json({
          thread: existing,
          targetUser: {
            id: targetUser.id,
            email: targetEmail,
            name: targetUser.user_metadata?.full_name || targetEmail.split('@')[0],
          },
        });
      }

      const { data: created, error: createErr } = await supabase
        .from('chat_threads')
        .insert({
          dm_key: dmKey,
          name: targetUser.user_metadata?.full_name || targetEmail.split('@')[0],
          type: 'dm',
          members,
        })
        .select()
        .single();

      if (createErr) return res.status(500).json({ error: createErr.message });

      return res.status(201).json({
        thread: created,
        targetUser: {
          id: targetUser.id,
          email: targetEmail,
          name: targetUser.user_metadata?.full_name || targetEmail.split('@')[0],
        },
      });
    }

    // 2. List all cloud threads the signed-in user belongs to
    if (action === 'list_threads') {
      const { data, error } = await supabase
        .from('chat_threads')
        .select('*')
        .contains('members', [myEmail])
        .order('created_at', { ascending: false });

      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ threads: data || [] });
    }

    // 3. List messages in a thread (with membership authorization check)
    if (action === 'list_messages') {
      const threadId = String(req.query.thread_id || body.thread_id || '').trim();
      if (!threadId) return res.status(400).json({ error: 'Missing thread_id' });

      const check = await ensureMember(threadId);
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const { data, error } = await supabase
        .from('chat_messages')
        .select('*')
        .eq('thread_id', threadId)
        .order('created_at', { ascending: true });

      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ messages: data || [] });
    }

    // 4. Send a real message saved in Supabase (with membership authorization check)
    if (action === 'send_message' && req.method === 'POST') {
      const { thread_id, text, file_data } = body;
      if (!thread_id || (!text && !file_data)) {
        return res.status(400).json({ error: 'Missing thread_id or message content' });
      }

      const check = await ensureMember(String(thread_id).trim());
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const { data, error } = await supabase
        .from('chat_messages')
        .insert({
          thread_id,
          sender_id: user.id,
          sender_email: myEmail,
          sender_name: myName,
          text: String(text || '').slice(0, 4000),
          file_data: file_data || null,
          reactions: {},
        })
        .select()
        .single();

      if (error) return res.status(500).json({ error: error.message });
      return res.status(201).json({ message: data });
    }


    // 5. Delete a single message (only sender or thread member)
    if (action === 'delete_message' && req.method === 'POST') {
      const { thread_id, message_id } = body;
      if (!thread_id || !message_id) {
        return res.status(400).json({ error: 'Missing thread_id or message_id' });
      }
      const check = await ensureMember(String(thread_id).trim());
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const { error } = await supabase
        .from('chat_messages')
        .delete()
        .eq('id', message_id)
        .eq('thread_id', thread_id);

      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ ok: true, deleted_message_id: message_id });
    }

    // 6. Delete an entire chat thread / conversation with a user
    if (action === 'delete_thread' && req.method === 'POST') {
      const threadId = String(body.thread_id || req.query.thread_id || '').trim();
      if (!threadId) return res.status(400).json({ error: 'Missing thread_id' });

      const check = await ensureMember(threadId);
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      // Delete messages first, then the thread itself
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
