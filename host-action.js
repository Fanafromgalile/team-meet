import { createClient } from '@supabase/supabase-js';
import { LiveKitAPI, TrackType } from 'livekit-server-sdk';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const authHeader = req.headers.authorization || '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    if (!jwt) {
      return res.status(401).json({ error: 'Missing Authorization token' });
    }

    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const { data: { user }, error: userError } = await supabase.auth.getUser(jwt);
    if (userError || !user) {
      return res.status(401).json({ error: 'Invalid or expired session' });
    }

    const { action, roomCode, locked } = req.body || {};
    if (!action || !roomCode) {
      return res.status(400).json({ error: 'Missing action or roomCode' });
    }

    const { data: meeting } = await supabase
      .from('meetings')
      .select('host_id')
      .eq('room_code', roomCode)
      .maybeSingle();

    if (meeting && meeting.host_id !== user.id) {
      return res.status(403).json({ error: 'Only the host can perform this action.' });
    }

    if (action === 'lock') {
      await supabase
        .from('meetings')
        .update({ is_locked: Boolean(locked) })
        .eq('room_code', roomCode);
      return res.status(200).json({ ok: true, locked: Boolean(locked) });
    }

    if (action === 'mute_all') {
      const hostUrl = process.env.LIVEKIT_URL
        .replace(/^wss:\/\//i, 'https://chat-e-wnn0i5uq.livekit.cloud')
        .replace(/^ws:\/\//i, 'https://chat-e-wnn0i5uq.livekit.cloud');

      const livekit = new LiveKitAPI({
        host: hostUrl,
        apiKey: process.env.LIVEKIT_API_KEY,
        secret: process.env.LIVEKIT_API_SECRET,
      });

      const participants = await livekit.room.listParticipants(roomCode);
      for (const p of participants) {
        if (p.identity === user.id) continue; // Keep host unmuted
        for (const t of p.tracks || []) {
          if (t.type === TrackType.AUDIO && !t.muted) {
            await livekit.room.mutePublishedTrack(roomCode, p.identity, t.sid, true);
          }
        }
      }
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Server error' });
  }
}
