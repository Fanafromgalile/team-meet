import { createClient } from '@supabase/supabase-js';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Missing Supabase env vars' });
  }

  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const match = /^Bearer\s+([A-Za-z0-9\-_.]+)$/.exec(authHeader.trim());
  const token = match ? match[1] : null;
  if (!token) {
    return res.status(401).json({ error: 'Missing or malformed Authorization Bearer token' });
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) {
    return res.status(401).json({ error: 'Invalid or expired session token' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: 'Missing GEMINI_API_KEY in Vercel environment variables.',
    });
  }

  const MODEL = 'gemini-3.5-flash-lite';
  const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { action, audio, mimeType, transcript } = body;

    if (action === 'transcribe') {
      if (!audio) {
        return res.status(400).json({ error: 'Missing audio data' });
      }

      const geminiRes = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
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
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 256,
          },
        }),
      });

      const data = await geminiRes.json();
      if (!geminiRes.ok) {
        console.error('Gemini transcribe error:', data);
        return res.status(geminiRes.status).json({
          error: data?.error?.message || 'Gemini transcription failed',
        });
      }

      const text =
        data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      return res.status(200).json({ text });
    }

    if (action === 'summarize') {
      if (!Array.isArray(transcript) || transcript.length === 0) {
        return res.status(400).json({ error: 'Missing transcript lines' });
      }

      const formatted = transcript
        .map((l) => `[${l.time}] ${l.speaker}: ${l.text}`)
        .join('\n');

      const geminiRes = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Summarize this meeting transcript clearly with three short sections: "Key Discussion Points", "Decisions Made", and "Action Items". Keep it concise and plain text.\n\nTranscript:\n${formatted}`,
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 600,
          },
        }),
      });

      const data = await geminiRes.json();
      if (!geminiRes.ok) {
        console.error('Gemini summarize error:', data);
        return res.status(geminiRes.status).json({
          error: data?.error?.message || 'Gemini summary failed',
        });
      }

      const summary =
        data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      return res.status(200).json({ summary });
    }


    if (action === 'ask_gemini') {
      const { messageText, conversationContext, question } = body;
      if (!messageText && !question) {
        return res.status(400).json({ error: 'Missing messageText or question' });
      }

      const promptParts = [];
      promptParts.push('You are Gemini AI built inside Teams Chat. Answer concisely, helpfully, and in plain text.');
      if (conversationContext) {
        promptParts.push(`Recent conversation context:\n${conversationContext}`);
      }
      if (messageText) {
        promptParts.push(`Selected message:\n"${messageText}"`);
      }
      promptParts.push(`User request: ${question || 'Explain this message, highlight any action items, and suggest a short reply.'}`);

      const geminiRes = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptParts.join('\n\n') }] }],
          generationConfig: { temperature: 0.35, maxOutputTokens: 500 },
        }),
      });

      const data = await geminiRes.json();
      if (!geminiRes.ok) {
        console.error('Gemini ask_gemini error:', data);
        return res.status(geminiRes.status).json({
          error: data?.error?.message || 'Gemini chat assistant failed',
        });
      }

      const answer =
        data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'No response from Gemini.';
      return res.status(200).json({ answer });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('ai-transcribe error:', err);
    return res.status(500).json({ error: err?.message || 'Internal AI error' });
  }
}
