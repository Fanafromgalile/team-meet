import { createClient } from '@supabase/supabase-js';
import { AccessToken } from 'livekit-server-sdk';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const livekitUrl = process.env.LIVEKIT_URL;
    const livekitApiKey = process.env.LIVEKIT_API_KEY;
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET;

    if (!supabaseUrl || !supabaseServiceKey) {
      return res.status(500).json({
        error: 'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in Vercel environment variables.',
      });
    }

    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
      return res.status(500).json({
        error: 'Missing LIVEKIT_URL, LIVEKIT_API_KEY, or LIVEKIT_API_SECRET in Vercel environment variables.',
      });
    }

    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;

    if (!bearerToken) {
      return res.status(401).json({ error: 'Missing Authorization token' });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(bearerToken);

    if (authError || !user) {
      return res.status(401).json({ error: 'Invalid or expired session token' });
    }

    const room = (req.query?.room || req.body?.room || '').toString().trim();
    const rawName = (
      req.query?.name ||
      req.body?.name ||
      user.user_metadata?.full_name ||
      user.email ||
      'Guest'
    )
      .toString()
      .trim();

    if (!room) {
      return res.status(400).json({ error: 'Missing room parameter' });
    }

    const at = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: user.id,
      name: rawName,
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
      identity: user.id,
      name: rawName,
    });
  } catch (err) {
    console.error('livekit-token error:', err);
    return res.status(500).json({
      error: err?.message || 'Internal server error generating LiveKit token',
    });
  }
}
