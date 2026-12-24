import { createClient } from '@supabase/supabase-js';
import { RoomServiceClient } from 'livekit-server-sdk';
function cleanEnv(v) { return String(v || '').trim().replace(/^['"]|['"]$/g, ''); }


export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const supabaseUrl = cleanEnv(process.env.SUPABASE_URL);
    const supabaseServiceKey = cleanEnv(process.env.SUPABASE_SERVICE_ROLE_KEY);
    const livekitUrl = cleanEnv(process.env.LIVEKIT_URL);
    const livekitApiKey = cleanEnv(process.env.LIVEKIT_API_KEY);
    const livekitApiSecret = cleanEnv(process.env.LIVEKIT_API_SECRET);

    if (!supabaseUrl || !supabaseServiceKey) return res.status(500).json({ error: 'Missing Supabase env vars' });
    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) return res.status(500).json({ error: 'Missing LiveKit env vars' });

    const authHeader = req.headers.authorization || req.headers.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) return res.status(401).json({ error: 'Missing Authorization token' });

    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Invalid session' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { action, room, locked, enabled, identity } = body;
    if (!action || !room) return res.status(400).json({ error: 'Missing action or room' });

    const baseRoomCode = String(room).includes('-br-') ? String(room).split('-br-')[0] : String(room);
    let { data: meetingRow } = await supabase
      .from('meetings')
      .select('host_id, host_email')
      .eq('room_code', room)
      .maybeSingle();

    if (!meetingRow && baseRoomCode !== room) {
      const { data: parentRow } = await supabase
        .from('meetings')
        .select('host_id, host_email')
        .eq('room_code', baseRoomCode)
        .maybeSingle();
      if (parentRow) meetingRow = parentRow;
    }

    if (!meetingRow) {
      return res.status(403).json({ error: 'Forbidden: room host record not found' });
    }

    const myEmail = (user.email || '').toLowerCase();
    const isHost =
      (meetingRow.host_id && meetingRow.host_id === user.id) ||
      (!meetingRow.host_id && (meetingRow.host_email || '').toLowerCase() === myEmail);

    if (!isHost) {
      return res.status(403).json({ error: 'Forbidden: only the meeting host can perform this action' });
    }

    const httpUrl = livekitUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
    const roomService = new RoomServiceClient(httpUrl, livekitApiKey, livekitApiSecret);

    async function updateMetaField(patch) {
      let current = {};
      try {
        const rooms = await roomService.listRooms([room]);
        if (rooms?.[0]?.metadata) current = JSON.parse(rooms[0].metadata);
      } catch {}
      const next = { ...current, ...patch, hostId: user.id };
      await roomService.updateRoomMetadata(room, JSON.stringify(next));
      return next;
    }

    if (action === 'mute_all') {
      const participants = await roomService.listParticipants(room);
      for (const p of participants) {
        if (p.identity === user.id) continue;
        for (const track of p.tracks || []) {
          const isAudio = track.type === 0 || track.type === 'AUDIO';
          if (isAudio && !track.muted) {
            await roomService.mutePublishedTrack(room, p.identity, track.sid, true);
          }
        }
      }
      return res.status(200).json({ ok: true, action: 'mute_all' });
    }

    if (action === 'lock_room') {
      const meta = await updateMetaField({ locked: Boolean(locked) });
      return res.status(200).json({ ok: true, action: 'lock_room', locked: Boolean(meta.locked) });
    }

    if (action === 'waiting_room') {
      const meta = await updateMetaField({ waitingRoom: Boolean(enabled) });
      return res.status(200).json({ ok: true, action: 'waiting_room', enabled: Boolean(meta.waitingRoom) });
    }

    if (action === 'admit_user') {
      if (!identity) return res.status(400).json({ error: 'Missing participant identity' });
      await roomService.updateParticipant(room, String(identity), {
        metadata: JSON.stringify({ waiting: false, admitted: true }),
        permission: { canPublish: true, canSubscribe: true, canPublishData: true },
      });
      return res.status(200).json({ ok: true, action: 'admit_user', identity });
    }

    if (action === 'kick_user') {
      if (!identity) return res.status(400).json({ error: 'Missing participant identity' });
      await roomService.removeParticipant(room, String(identity));
      return res.status(200).json({ ok: true, action: 'kick_user', identity });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('host-action error:', err);
    return res.status(500).json({ error: err?.message || 'Host action failed' });
  }
}
