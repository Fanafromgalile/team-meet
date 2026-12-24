import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { AccessToken } from 'livekit-server-sdk';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const livekitUrl = process.env.LIVEKIT_URL;
    const livekitApiKey = process.env.LIVEKIT_API_KEY;
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET;

    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
      return res.status(500).json({ error: 'Missing LiveKit env vars' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const query = req.query || {};
    const room = (body.room || query.room || '').toString().trim();
    const isGuest = (body.guest || query.guest || '').toString() === '1';

    if (!room) {
      return res.status(400).json({ error: 'Missing room parameter' });
    }

    let participantName = (body.participant || body.name || query.participant || query.name || 'Guest').toString().trim();
    let participantIdentity = (body.participantID || body.identity || query.participantID || query.identity || '').toString().trim();

    if (isGuest) {
      // Guest mode: always assign a server-generated identity to prevent spoofing
      participantIdentity = `guest-${crypto.randomUUID()}`;
      participantName = `${(participantName || 'Guest').slice(0, 60)} (Guest)`;
    } else {
      if (!supabaseUrl || !supabaseServiceKey) {
        return res.status(500).json({ error: 'Missing Supabase env vars' });
      }
      const authHeader = req.headers.authorization || '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!bearerToken) return res.status(401).json({ error: 'Missing Authorization token' });

      const supabase = createClient(supabaseUrl, supabaseServiceKey);
      const { data: { user }, error: authError } = await supabase.auth.getUser(bearerToken);
      if (authError || !user) return res.status(401).json({ error: 'Invalid or expired session token' });

      participantName = (body.participant || body.name || query.participant || query.name || user.user_metadata?.full_name || user.email || 'Member').toString().trim();
      participantIdentity = (body.participantID || body.identity || query.participantID || query.identity || user.id).toString().trim();
    }

    // Server-side Meeting PIN check (if the room has a pin_hash in Supabase meetings table)
    if (supabaseUrl && supabaseServiceKey) {
      const pinCheckClient = createClient(supabaseUrl, supabaseServiceKey);
      const { data: meetingRow } = await pinCheckClient
        .from('meetings')
        .select('pin_hash, host_email')
        .eq('room_code', room)
        .maybeSingle();

      if (meetingRow?.pin_hash) {
        const providedPin = (body.pin || query.pin || '').toString().trim();
        const isHost = !isGuest && participantName && meetingRow.host_email &&
          (query.host_bypass === '1' || false);
        if (!isHost) {
          const providedHash = providedPin
            ? crypto.createHash('sha256').update(providedPin).digest('hex')
            : '';
          if (providedHash !== meetingRow.pin_hash) {
            return res.status(403).json({
              error: providedPin ? 'Incorrect meeting PIN' : 'This meeting requires a 4-digit PIN',
              pinRequired: true,
            });
          }
        }
      }
    }

    const at = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: participantIdentity,
      name: participantName,
    });
    at.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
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
    });
  } catch (err) {
    console.error('livekit-token error:', err);
    return res.status(500).json({ error: err?.message || 'Internal server error' });
  }
}
