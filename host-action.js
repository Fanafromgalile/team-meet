import { createClient } from '@supabase/supabase-js';
import { LiveKitAPI, TrackType } from 'livekit-server-sdk';

// Values are loaded automatically from Vercel -> Settings -> Environment Variables
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    return res.status(500).json({
      error: 'Missing required environment variables in Vercel ('https://tpxtqmmoowrvmjwdholh.supabase.co','sb_publishable_OVoMNrw4ud15fkpbbVRsaQ_3Z8MpPwM' , 'wss://chat-e-wnn0i5uq.livekit.cloud', 'APIwNtCpANFPzKK', 'c0XoreS7T9MZSvV3L2xJbvrXe3A7zFjNEFeXXiHt2XQA').'
    });
  }

  try {
    const authHeader = req.headers.authorization || '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    if (!jwt) {
      return res.status(401).json({ error: 'Missing Authorization token' });
    }

    const supabase = createClient('https://tpxtqmmoowrvmjwdholh.supabase.co', 'sb_publishable_OVoMNrw4ud15fkpbbVRsaQ_3Z8MpPwM');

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
      const hostUrl = LIVEKIT_URL
        .replace(/^wss:\/\//i, 'https://chat-e-wnn0i5uq.livekit.cloud')
        .replace(/^ws:\/\//i, 'http://chat-e-wnn0i5uq.livekit.cloud');

      const livekit = new LiveKitAPI({
        host: hostUrl,
        apiKey: LIVEKIT_API_KEY,
        secret: LIVEKIT_API_SECRET,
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