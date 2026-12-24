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

async function callGeminiWithFallback(apiKey, payloadBody) {
  const models = [
    cleanEnv(process.env.GEMINI_MODEL),
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
  ].filter(Boolean);

  let lastStatus = 500;
  let lastData = null;

  for (const model of [...new Set(models)]) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payloadBody),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, status: 200, data };
    lastStatus = res.status;
    lastData = data;
    if (res.status !== 404 && res.status !== 400) break;
  }

  return { ok: false, status: lastStatus, data: lastData };
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const supabaseUrl = cleanEnv(process.env.SUPABASE_URL);
  const serviceKey = getServerSupabaseKey();
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Missing Supabase env vars' });
  }

  const authHeader = String(req.headers.authorization || req.headers.Authorization || '').trim();
  const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ error: 'Missing or malformed Authorization Bearer token' });
  }

  const supabase = createServerSupabase(supabaseUrl, serviceKey);
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) {
    return res.status(401).json({ error: 'Invalid or expired session token' });
  }

  const apiKey = cleanEnv(process.env.GEMINI_API_KEY);
  if (!apiKey) {
    return res.status(500).json({
      error: 'Missing GEMINI_API_KEY in Vercel environment variables.',
    });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { action, audio, mimeType, transcript } = body;

    if (action === 'transcribe') {
      if (!audio) return res.status(400).json({ error: 'Missing audio data' });

      const result = await callGeminiWithFallback(apiKey, {
        contents: [
          {
            parts: [
              {
                text: 'Transcribe the spoken speech in this audio clip accurately and concisely. Output ONLY the spoken words. If there is only silence or background noise with no clear speech, output exactly [SILENCE].',
              },
              {
                inline_data: {
                  mime_type: mimeType || 'audio/webm',
                  data: audio,
                },
              },
            ],
          },
        ],
        generationConfig: { temperature: 0.1, maxOutputTokens: 256 },
      });

      if (!result.ok) {
        return res.status(result.status).json({
          error: result.data?.error?.message || 'Gemini transcription failed',
        });
      }
      const text = result.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      return res.status(200).json({ text });
    }

    if (action === 'summarize') {
      if (!Array.isArray(transcript) || transcript.length === 0) {
        return res.status(400).json({ error: 'Missing transcript lines' });
      }
      const formatted = transcript.map((l) => `[${l.time}] ${l.speaker}: ${l.text}`).join('\n');

      const result = await callGeminiWithFallback(apiKey, {
        contents: [
          {
            parts: [
              {
                text: `Summarize this meeting transcript clearly with three short sections: "Key Discussion Points", "Decisions Made", and "Action Items". Keep it concise and plain text.\n\nTranscript:\n${formatted}`,
              },
            ],
          },
        ],
        generationConfig: { temperature: 0.3, maxOutputTokens: 600 },
      });

      if (!result.ok) {
        return res.status(result.status).json({
          error: result.data?.error?.message || 'Gemini summary failed',
        });
      }
      const summary = result.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      return res.status(200).json({ summary });
    }

    if (action === 'ask_gemini') {
      const { messageText, conversationContext, question } = body;
      if (!messageText && !question) {
        return res.status(400).json({ error: 'Missing messageText or question' });
      }

      const promptParts = [
        'You are Gemini AI built inside Teams Chat. Answer concisely, helpfully, and in plain text.',
      ];
      if (conversationContext) promptParts.push(`Recent conversation context:\n${conversationContext}`);
      if (messageText) promptParts.push(`Selected message:\n"${messageText}"`);
      promptParts.push(
        `User request: ${question || 'Explain this message, highlight any action items, and suggest a short reply.'}`
      );

      const result = await callGeminiWithFallback(apiKey, {
        contents: [{ parts: [{ text: promptParts.join('\n\n') }] }],
        generationConfig: { temperature: 0.35, maxOutputTokens: 500 },
      });

      if (!result.ok) {
        return res.status(result.status).json({
          error: result.data?.error?.message || 'Gemini chat assistant failed',
        });
      }
      const answer = result.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'No response from Gemini.';
      return res.status(200).json({ answer });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('ai-transcribe error:', err);
    return res.status(500).json({ error: err?.message || 'Internal AI error' });
  }
}
