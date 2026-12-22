import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Missing Supabase env vars' });
  }

  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) return res.status(401).json({ error: 'Missing Authorization token' });

  const supabase = createClient(supabaseUrl, serviceKey);
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return res.status(401).json({ error: 'Invalid session' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const action = req.query.action || body.action;

    // 1. Lookup registered user by email
    if (action === 'lookup_user') {
      const email = String(req.query.email || body.email || '').trim().toLowerCase();
      if (!email) return res.status(400).json({ error: 'Missing email' });

      const { data, error } = await supabase.auth.admin.listUsers();
      if (error) return res.status(500).json({ error: error.message });

      const match = (data?.users || []).find((u) => (u.email || '').toLowerCase() === email);
      if (!match) return res.status(404).json({ error: 'No registered user found with that email' });

      return res.status(200).json({
        user: {
          id: match.id,
          email: match.email,
          name: match.user_metadata?.full_name || match.email.split('@')[0],
          avatar_url: match.user_metadata?.avatar_url || '',
        },
      });
    }

    // 2. List meetings visible to BOTH inviter (host_email) and invitees
    if (action === 'list') {
      const userEmail = (user.email || '').toLowerCase();
      const { data, error } = await supabase
        .from('meetings')
        .select('*')
        .order('start_time', { ascending: true });

      if (error) return res.status(500).json({ error: error.message });

      const visible = (data || []).filter((m) => {
        const isHost = (m.host_email || '').toLowerCase() === userEmail;
        const isInvitee = Array.isArray(m.invitees) && m.invitees.some((e) => e.toLowerCase() === userEmail);
        return isHost || isInvitee;
      });
      return res.status(200).json({ meetings: visible });
    }

    // 3. Create a meeting and store invitees
    if (action === 'create' && req.method === 'POST') {
      const { title, description, room_code, start_time, invitees } = body;
      if (!title || !room_code || !start_time) {
        return res.status(400).json({ error: 'Missing title, room_code, or start_time' });
      }

      const cleanInvitees = Array.isArray(invitees)
        ? [...new Set(invitees.map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
        : [];

      const { data, error } = await supabase
        .from('meetings')
        .insert({
          title,
          description: description || '',
          room_code,
          start_time,
          host_id: user.id,
          host_email: (user.email || '').toLowerCase(),
          invitees: cleanInvitees,
          reminder_sent: false,
        })
        .select()
        .single();

      if (error) return res.status(500).json({ error: error.message });
      return res.status(201).json({ meeting: data });
    }


    // 4. Set or clear a server-side 4-digit Meeting PIN (stored as SHA-256 hash)
    if (action === 'set_pin' && req.method === 'POST') {
      const { room_code, pin } = body;
      if (!room_code) return res.status(400).json({ error: 'Missing room_code' });
      const cleanPin = String(pin || '').replace(/\D/g, '').slice(0, 4);
      const pinHash = cleanPin.length === 4
        ? crypto.createHash('sha256').update(cleanPin).digest('hex')
        : null;

      const { data: existing } = await supabase
        .from('meetings')
        .select('id, host_id')
        .eq('room_code', room_code)
        .maybeSingle();

      if (existing) {
        const { error: updErr } = await supabase
          .from('meetings')
          .update({ pin_hash: pinHash })
          .eq('id', existing.id);
        if (updErr) return res.status(500).json({ error: updErr.message });
      } else if (pinHash) {
        const { error: insErr } = await supabase
          .from('meetings')
          .insert({
            title: room_code,
            room_code,
            start_time: new Date().toISOString(),
            host_id: user.id,
            host_email: (user.email || '').toLowerCase(),
            invitees: [],
            pin_hash: pinHash,
          });
        if (insErr) return res.status(500).json({ error: insErr.message });
      }
      return res.status(200).json({ ok: true, pinEnabled: Boolean(pinHash) });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('api/meetings error:', err);
    return res.status(500).json({ error: err?.message || 'Internal error' });
  }
}
