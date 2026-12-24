import { createClient } from '@supabase/supabase-js';
function cleanEnv(v) { return String(v || '').trim().replace(/^['"]|['"]$/g, ''); }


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
  const serviceKey = cleanEnv(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const resendKey = cleanEnv(process.env.RESEND_API_KEY);
  const fromEmail = cleanEnv(process.env.REMINDER_FROM_EMAIL) || 'reminders@company.com';
  const appUrl = cleanEnv(process.env.APP_URL) || `https://${req.headers.host}`;

  if (!supabaseUrl || !serviceKey || !resendKey) {
    return res.status(500).json({ error: 'Missing SUPABASE_* or RESEND_API_KEY env vars' });
  }

  try {
    const supabase = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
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
            <h2 style="color:#059669;margin:0 0 10px;">Teams Meeting Reminder</h2>
            <p>Your meeting <strong>${escapeHtml(m.title)}</strong> is starting soon.</p>
            <p style="color:#616161;">Time: ${new Date(m.start_time).toUTCString()}</p>
            <a href="${escapeHtml(joinLink)}" style="display:inline-block;margin-top:12px;padding:12px 20px;background:#059669;color:#ffffff;text-decoration:none;font-weight:700;border-radius:8px;">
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
