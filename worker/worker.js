// Merchanica lead tracker: /go/ click -> WhatsApp message (Wazzup) -> Meta CAPI "Lead"
//
// Bindings (Cloudflare Worker settings):
//   KV namespace:  LEADS
//   Variables:     PIXEL_ID        = 2712563762528333
//                  WEBHOOK_SECRET  = any random string (part of the Wazzup webhook URL)
//                  TEST_EVENT_CODE = (optional) code from Events Manager > Test events
//                  ALLOWED_ORIGIN  = https://umcaty-wq.github.io
//   Secret:        CAPI_TOKEN      = Conversions API access token
//
// Routes:
//   POST /c                    <- called by /go/ page before redirect, stores click data by ref
//   POST /wazzup/<SECRET>      <- Wazzup webhook, sends Lead on first inbound message with a ref

const GRAPH = 'https://graph.facebook.com/v24.0';
const CLICK_TTL = 60 * 60 * 24 * 7;   // keep click data 7 days
const LEAD_TTL = 60 * 60 * 24 * 90;   // one Lead per phone per 90 days
const REF_RE = /#([A-Z0-9]{6})\b/;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });

    if (url.pathname === '/c' && req.method === 'POST') {
      let d = {};
      try { d = JSON.parse(await req.text()); } catch (e) {}
      const ref = String(d.ref || '').toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(ref)) return new Response('bad ref', { status: 400, headers: cors });
      const click = {
        ts: Math.floor(Date.now() / 1000),
        fbc: str(d.fbc, 300), fbp: str(d.fbp, 100), url: str(d.url, 1000),
        utm: d.utm && typeof d.utm === 'object' ? d.utm : {},
        ip: req.headers.get('CF-Connecting-IP') || '',
        ua: req.headers.get('User-Agent') || '',
      };
      await env.LEADS.put('click:' + ref, JSON.stringify(click), { expirationTtl: CLICK_TTL });
      return new Response('ok', { headers: cors });
    }

    if (url.pathname === '/wazzup/' + env.WEBHOOK_SECRET && req.method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch (e) {}
      if (body.test) return new Response('ok');               // Wazzup test ping on subscribe
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      ctx.waitUntil(Promise.all(msgs.map(m => handleMessage(m, env))));
      return new Response('ok');
    }

    return new Response('not found', { status: 404 });
  },
};

async function handleMessage(m, env) {
  if (m.status !== 'inbound' || m.isEcho) return;
  if (m.chatType && m.chatType !== 'whatsapp') return;
  const match = REF_RE.exec(String(m.text || ''));
  if (!match) return;                                          // no ref = not from the ad page
  const phone = String(m.chatId || '').replace(/\D/g, '');
  if (!phone) return;

  const leadKey = 'lead:' + phone;
  if (await env.LEADS.get(leadKey)) return;                    // already counted this person

  const raw = await env.LEADS.get('click:' + match[1]);
  const click = raw ? JSON.parse(raw) : {};

  const user_data = {
    ph: [await sha256(phone)],
    external_id: [await sha256(phone)],
  };
  if (click.fbc) user_data.fbc = click.fbc;
  if (click.fbp) user_data.fbp = click.fbp;
  if (click.ip) user_data.client_ip_address = click.ip;
  if (click.ua) user_data.client_user_agent = click.ua;

  const event = {
    event_name: 'Lead',
    event_time: Math.floor(Date.now() / 1000),
    event_id: 'lead_' + phone,
    action_source: 'website',
    event_source_url: click.url || 'https://umcaty-wq.github.io/merchanica-picks/go/',
    user_data,
    custom_data: { lead_source: 'whatsapp', ref: match[1], ...(click.utm || {}) },
  };
  const payload = { data: [event] };
  if (env.TEST_EVENT_CODE) payload.test_event_code = env.TEST_EVENT_CODE;

  const res = await fetch(`${GRAPH}/${env.PIXEL_ID}/events?access_token=${encodeURIComponent(env.CAPI_TOKEN)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  console.log('CAPI', res.status, text);
  if (res.ok) await env.LEADS.put(leadKey, '1', { expirationTtl: LEAD_TTL });
}

function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
