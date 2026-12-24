import crypto from 'crypto';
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


async function findUserByEmailPaginated(supabase, targetEmail) {
  try {
    const { data: prof, error: profErr } = await supabase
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

  let page = 1;
  const perPage = 1000;
  while (page <= 50) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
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
    return res.status(500).json({ error: 'Missing Supabase env vars' });
  }

  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) return res.status(401).json({ error: 'Missing Authorization token' });

  const supabase = createServerSupabase(supabaseUrl, serviceKey);
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return res.status(401).json({ error: 'Invalid session' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const action = req.query.action || body.action;
    const myEmail = (user.email || '').toLowerCase();

    if (action === 'lookup_user') {
      const email = String(req.query.email || body.email || '').trim().toLowerCase();
      if (!email) return res.status(400).json({ error: 'Missing email' });

      const match = await findUserByEmailPaginated(supabase, email);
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

    if (action === 'list') {
      const { data, error } = await supabase
        .from('meetings')
        .select('id, title, description, room_code, start_time, host_id, host_email, invitees, reminder_sent, created_at')
        .neq('description', '[INSTANT]')
        .order('start_time', { ascending: true });

      if (error) return res.status(500).json({ error: error.message });

      const visible = (data || []).filter((m) => {
        const isHost = m.host_id === user.id || (m.host_email || '').toLowerCase() === myEmail;
        const isInvitee = Array.isArray(m.invitees) && m.invitees.some((e) => String(e).toLowerCase() === myEmail);
        return isHost || isInvitee;
      });
      return res.status(200).json({ meetings: visible });
    }

    if (action === 'create' && req.method === 'POST') {
      const { title, description, room_code, start_time, invitees } = body;
      if (!title || !room_code || !start_time) {
        return res.status(400).json({ error: 'Missing title, room_code, or start_time' });
      }

      const cleanInvitees = Array.isArray(invitees)
        ? [...new Set(invitees.map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
        : [];
      const safeDesc = description === '[INSTANT]' ? '' : (description || '');

      const { data, error } = await supabase
        .from('meetings')
        .insert({
          title: String(title).slice(0, 200),
          description: String(safeDesc).slice(0, 2000),
          room_code: String(room_code).slice(0, 120),
          start_time,
          host_id: user.id,
          host_email: myEmail,
          invitees: cleanInvitees,
          reminder_sent: false,
        })
        .select('id, title, description, room_code, start_time, host_id, host_email, invitees, reminder_sent, created_at')
        .single();

      if (error) return res.status(500).json({ error: error.message });
      return res.status(201).json({ meeting: data });
    }

    if (action === 'set_pin' && req.method === 'POST') {
      const { room_code, pin } = body;
      if (!room_code) return res.status(400).json({ error: 'Missing room_code' });
      const rawPin = String(pin || '').trim();
      const cleanPin = rawPin.replace(/\D/g, '');
      if (rawPin && cleanPin.length !== 4) {
        return res.status(400).json({ error: 'PIN must be exactly 4 digits' });
      }
      const pinHash = cleanPin.length === 4
        ? crypto.createHash('sha256').update(cleanPin).digest('hex')
        : null;

      const { data: existing } = await supabase
        .from('meetings')
        .select('id, host_id, host_email')
        .eq('room_code', room_code)
        .maybeSingle();

      if (existing) {
        const isOwner =
          (existing.host_id && existing.host_id === user.id) ||
          (!existing.host_id && (existing.host_email || '').toLowerCase() === myEmail);
        if (!isOwner) {
          return res.status(403).json({ error: 'Forbidden: only the meeting host can change or remove the PIN' });
        }

        const { error: updErr } = await supabase
          .from('meetings')
          .update({ pin_hash: pinHash })
          .eq('id', existing.id);
        if (updErr) return res.status(500).json({ error: updErr.message });
      } else if (pinHash) {
        const { error: insErr } = await supabase
          .from('meetings')
          .insert({
            title: String(room_code).slice(0, 120),
            description: '[INSTANT]',
            room_code: String(room_code).slice(0, 120),
            start_time: new Date().toISOString(),
            host_id: user.id,
            host_email: myEmail,
            invitees: [],
            pin_hash: pinHash,
            reminder_sent: true,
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
