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


function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const cronSecret = cleanEnv(process.env.CRON_SECRET);
  if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized: valid CRON_SECRET required' });
  }

  const supabaseUrl = cleanEnv(process.env.SUPABASE_URL);
  const serviceKey = getServerSupabaseKey();
  const resendKey = cleanEnv(process.env.RESEND_API_KEY);
  const fromEmail = cleanEnv(process.env.REMINDER_FROM_EMAIL) || 'reminders@company.com';
  const appUrl = cleanEnv(process.env.APP_URL) || `https://${req.headers.host}`;

  if (!supabaseUrl || !serviceKey || !resendKey) {
    return res.status(500).json({ error: 'Missing SUPABASE_* or RESEND_API_KEY env vars' });
  }

  try {
    const supabase = createServerSupabase(supabaseUrl, serviceKey);
    const now = Date.now();
    const windowEnd = now + 35 * 60 * 1000;

    const { data: meetings, error } = await supabase
      .from('meetings')
      .select('*')
      .eq('reminder_sent', false)
      .neq('description', '[INSTANT]')
      .gte('start_time', new Date(now).toISOString())
      .lte('start_time', new Date(windowEnd).toISOString());

    if (error) return res.status(500).json({ error: error.message });

    let sentCount = 0;
    for (const m of meetings || []) {
      const hostEmail = (m.host_email || '').trim().toLowerCase();
      const invitees = [...new Set((m.invitees || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
      const toField = hostEmail ? [hostEmail] : (invitees.length ? [invitees[0]] : []);
      if (!toField.length) continue;
      const bccField = invitees.filter((e) => e !== toField[0]);

      const joinLink = `${appUrl}/?room=${encodeURIComponent(m.room_code)}`;
      const emailPayload = {
        from: `Teams <${fromEmail}>`,
        to: toField,
        subject: `Reminder: "${m.title}" starts in 30 minutes`,
        html: `
          <div style="font-family:sans-serif;background:#f5f5f5;color:#242424;padding:24px;border-radius:12px;border:1px solid #e1e1e1;">
            <h2 style="color:#2563eb;margin:0 0 10px;">Teams Meeting Reminder</h2>
            <p>Your meeting <strong>${escapeHtml(m.title)}</strong> is starting soon.</p>
            <p style="color:#616161;">Time: ${new Date(m.start_time).toUTCString()}</p>
            <a href="${escapeHtml(joinLink)}" style="display:inline-block;margin-top:12px;padding:12px 20px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:700;border-radius:8px;">
              Join Video Conference
            </a>
          </div>
        `,
      };
      if (bccField.length > 0) emailPayload.bcc = bccField;

      const emailRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resendKey}`,
        },
        body: JSON.stringify(emailPayload),
      });

      if (emailRes.ok) {
        await supabase.from('meetings').update({ reminder_sent: true }).eq('id', m.id);
        sentCount++;
      }
    }

    return res.status(200).json({ ok: true, remindersSent: sentCount });
  } catch (err) {
    console.error('send-reminders error:', err);
    return res.status(500).json({ error: err?.message || 'Reminder job failed' });
  }
}
