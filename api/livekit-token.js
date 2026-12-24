import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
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


function safePinMatch(providedPin, storedHexHash) {
  if (!providedPin || !storedHexHash) return false;
  const providedHash = crypto.createHash('sha256').update(providedPin).digest('hex');
  try {
    const a = Buffer.from(providedHash, 'hex');
    const b = Buffer.from(storedHexHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const supabaseUrl = cleanEnv(process.env.SUPABASE_URL);
    const supabaseServiceKey = getServerSupabaseKey();
    const livekitUrl = cleanEnv(process.env.LIVEKIT_URL);
    const livekitApiKey = cleanEnv(process.env.LIVEKIT_API_KEY);
    const livekitApiSecret = cleanEnv(process.env.LIVEKIT_API_SECRET);

    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
      return res.status(500).json({ error: 'Missing LiveKit env vars' });
    }
    if (!supabaseUrl || !supabaseServiceKey) {
      return res.status(500).json({ error: 'Missing Supabase env vars' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const query = req.query || {};
    const room = (body.room || query.room || '').toString().trim();
    const isGuest = (body.guest || query.guest || '').toString() === '1';

    if (!room || room.length > 120) {
      return res.status(400).json({ error: 'Invalid or missing room parameter' });
    }

    const supabase = createServerSupabase(supabaseUrl, supabaseServiceKey);

    let verifiedUser = null;
    let participantName = 'Guest';
    let participantIdentity = '';

    if (isGuest) {
      const rawGuestName = (body.participant || body.name || query.participant || query.name || 'Guest').toString().trim();
      participantIdentity = `guest-${crypto.randomUUID()}`;
      participantName = `${(rawGuestName || 'Guest').slice(0, 50)} (Guest)`;
    } else {
      const authHeader = req.headers.authorization || req.headers.Authorization || '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) return res.status(401).json({ error: 'Missing Authorization token' });

      const { data: { user }, error: authError } = await supabase.auth.getUser(bearerToken);
      if (authError || !user) return res.status(401).json({ error: 'Invalid or expired session token' });

      verifiedUser = user;
      // Always derive identity & display name from verified Supabase user to prevent impersonation
      participantIdentity = user.id;
      const metaName = (user.user_metadata?.full_name || '').toString().trim();
      const emailPrefix = (user.email || 'Member').split('@')[0];
      participantName = (metaName || emailPrefix || 'Member').slice(0, 60);
    }

    const baseRoomCode = room.includes('-br-') ? room.split('-br-')[0] : room;
    let { data: meetingRow } = await supabase
      .from('meetings')
      .select('id, pin_hash, host_id, host_email')
      .eq('room_code', room)
      .maybeSingle();

    if (!meetingRow && baseRoomCode !== room) {
      const { data: parentRow } = await supabase
        .from('meetings')
        .select('id, pin_hash, host_id, host_email')
        .eq('room_code', baseRoomCode)
        .maybeSingle();
      if (parentRow) meetingRow = parentRow;
    }

    // Claim host ownership when a signed-in user creates a new instant meeting
    if (!meetingRow && verifiedUser) {
      const { data: claimed } = await supabase
        .from('meetings')
        .insert({
          title: room,
          description: '[INSTANT]',
          room_code: room,
          start_time: new Date().toISOString(),
          host_id: verifiedUser.id,
          host_email: (verifiedUser.email || '').toLowerCase(),
          invitees: [],
          reminder_sent: true,
        })
        .select('id, pin_hash, host_id, host_email')
        .maybeSingle();
      if (claimed) meetingRow = claimed;
    }

    const isHost = Boolean(
      verifiedUser &&
      meetingRow &&
      (
        (meetingRow.host_id && meetingRow.host_id === verifiedUser.id) ||
        (!meetingRow.host_id &&
          meetingRow.host_email &&
          meetingRow.host_email.toLowerCase() === (verifiedUser.email || '').toLowerCase())
      )
    );

    // 1. Server-side Meeting PIN check (verified host is exempt; no query-param bypass)
    if (meetingRow?.pin_hash && !isHost) {
      const providedPin = (body.pin || query.pin || '').toString().trim();
      if (!safePinMatch(providedPin, meetingRow.pin_hash)) {
        return res.status(403).json({
          error: providedPin ? 'Incorrect meeting PIN' : 'This meeting requires a 4-digit PIN',
          pinRequired: true,
        });
      }
    }

    // 2. Check LiveKit Room Metadata for Room Lock & Waiting Room
    let inWaitingRoom = false;
    try {
      const httpUrl = livekitUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
      const roomService = new RoomServiceClient(httpUrl, livekitApiKey, livekitApiSecret);
      const activeRooms = await roomService.listRooms([room]);
      const lkRoom = activeRooms?.[0];
      if (lkRoom?.metadata) {
        const meta = JSON.parse(lkRoom.metadata);
        if (meta.locked && !isHost) {
          return res.status(403).json({ error: 'This meeting room is locked by the host.' });
        }
        if (meta.waitingRoom && !isHost) {
          inWaitingRoom = true;
        }
      }
    } catch {}

    const at = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: participantIdentity,
      name: participantName,
      metadata: JSON.stringify({ isHost, isGuest, waiting: inWaitingRoom }),
    });
    at.addGrant({
      roomJoin: true,
      room,
      canPublish: !inWaitingRoom,
      canSubscribe: !inWaitingRoom,
      canPublishData: true,
    });
    const token = await at.toJwt();

    return res.status(200).json({
      token,
      url: livekitUrl,
      wsUrl: livekitUrl,
      livekitUrl,
      room,
      participant: participantName,
      participantID: participantIdentity,
      identity: participantIdentity,
      name: participantName,
      isGuest,
      isHost,
      waiting: inWaitingRoom,
    });
  } catch (err) {
    console.error('livekit-token error:', err);
    return res.status(500).json({ error: err?.message || 'Internal server error' });
  }
}
