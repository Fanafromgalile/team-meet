import { createClient } from '@supabase/supabase-js';

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');

  // Optional Vercel CRON_SECRET verification
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.REMINDER_FROM_EMAIL || 'reminders@company.com';
  const appUrl = process.env.APP_URL || `https://${req.headers.host}`;

  if (!supabaseUrl || !serviceKey || !resendKey) {
    return res.status(500).json({ error: 'Missing SUPABASE_*, or RESEND_API_KEY env vars' });
  }

  try {
    const supabase = createClient(supabaseUrl, serviceKey);
    const now = Date.now();
    const windowEnd = now + 35 * 60 * 1000; // next ~35 mins

    const { data: meetings, error } = await supabase
      .from('meetings')
      .select('*')
      .eq('reminder_sent', false)
      .gte('start_time', new Date(now).toISOString())
      .lte('start_time', new Date(windowEnd).toISOString());

    if (error) return res.status(500).json({ error: error.message });

    let sentCount = 0;
    for (const m of meetings || []) {
      const recipients = [...new Set([m.host_email, ...(m.invitees || [])].filter(Boolean))];
      if (!recipients.length) continue;

      const joinLink = `${appUrl}/?room=${encodeURIComponent(m.room_code)}`;
      const emailRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resendKey}`,
        },
        body: JSON.stringify({
          from: `Teams <${fromEmail}>`,
          to: recipients,
          subject: `Reminder: "${m.title}" starts in 30 minutes`,
          html: `
            <div style="font-family:sans-serif;background:#090b14;color:#f3f7f5;padding:24px;border-radius:12px;">
              <h2 style="color:#6366f1;margin:0 0 10px;">Teams Meeting Reminder</h2>
              <p>Your meeting <strong>${escapeHtml(m.title)}</strong> is starting soon.</p>
              <p style="color:#9aa4bf;">Time: ${new Date(m.start_time).toUTCString()}</p>
              <a href="${joinLink}" style="display:inline-block;margin-top:12px;padding:12px 20px;background:#6366f1;color:#ffffff;text-decoration:none;font-weight:700;border-radius:8px;">
                Join Video Conference
              </a>
            </div>
          `,
        }),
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
