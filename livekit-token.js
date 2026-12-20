import { createClient } from '@supabase/supabase-js';import { createClient } from '@supabase/supabase-js';
import { AccessToken } from 'livekit-server-sdk';

// Values are loaded automatically from Vercel -> Settings -> Environment Variables
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Helpful check if any Vercel Environment Variable is missing
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    return res.status(500).json({
      error: 'Missing required environment variables in Vercel ('https://tpxtqmmoowrvmjwdholh.supabase.co', 'sb_publishable_OVoMNrw4ud15fkpbbVRsaQ_3Z8MpPwM', 'wss://chat-e-wnn0i5uq.livekit.cloud', 'APIwNtCpANFPzKK','c0XoreS7T9MZSvV3L2xJbvrXe3A7zFjNEFeXXiHt2XQA' ).'
    });
  }

  try {
    const authHeader = req.headers.authorization || '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    if (!jwt) {
      return res.status(401).json({ error: 'Missing Authorization token' });
    }

    const supabase = createClient('https://tpxtqmmoowrvmjwdholh.supabase.co', 'sb_publishable_OVoMNrw4ud15fkpbbVRsaQ_3Z8MpPwM');

    // 1. Verify Supabase user
    const { data: { user }, error: userError } = await supabase.auth.getUser(jwt);
    if (userError || !user) {
      return res.status(401).json({ error: 'Invalid or expired session' });
    }

    const room = (req.query.room || '').toString().trim();
    const displayName = (req.query.name || '').toString().trim();
    if (!room) {
      return res.status(400).json({ error: 'Missing room code' });
    }

    // 2. Check if room is locked
    const { data: meeting } = await supabase
      .from('meetings')
      .select('host_id, is_locked')
      .eq('room_code', room)
      .maybeSingle();

    if (meeting?.is_locked && meeting.host_id !== user.id) {
      return res.status(403).json({ error: 'This meeting is locked by the host.' });
    }

    // 3. Get avatar URL from profiles
    const { data: profile } = await supabase
      .from('profiles')
      .select('avatar_url, full_name')
      .eq('id', user.id)
      .maybeSingle();

    const name = displayName || profile?.full_name || user.user_metadata?.full_name || user.email || 'Guest';

    // 4. Sign LiveKit token
    const at = new AccessToken('APIwNtCpANFPzKK', 'c0XoreS7T9MZSvV3L2xJbvrXe3A7zFjNEFeXXiHt2XQA', {
      identity: user.id,
      name,
      metadata: JSON.stringify({ avatarUrl: profile?.avatar_url || null }),
      ttl: '2h',
    });

    at.addGrant({
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    const token = await at.toJwt();

    return res.status(200).json({
      token,
      livekitUrl: LIVEKIT_URL,
      isHost: Boolean(meeting && meeting.host_id === user.id),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Server error' });
  }
}