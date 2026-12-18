// Divinity app link server: turns a 6-digit code from the bot (.div link) into the hero save.
// Needs env vars: DIV_SUPABASE_URL, DIV_SUPABASE_KEY (service_role key). Must be the SAME Supabase project the bot uses for links.
const express = require('express');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');

const url = process.env.DIV_SUPABASE_URL || process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.DIV_SUPABASE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) console.error('Missing DIV_SUPABASE_URL / DIV_SUPABASE_KEY');
const sb = createClient(url || 'http://missing', key || 'missing', { auth: { persistSession: false }, realtime: { transport: require('ws') } });

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));

const cors = (req, res, next) => {
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
};

// Wrong-guess limits: 5 per IP / 10 min, 60 total / 5 min
const tries = new Map();
let fails = { n: 0, reset: 0 };
function limited(ip, add) {
  const now = Date.now();
  if (now > fails.reset) fails = { n: 0, reset: now + 5 * 60 * 1000 };
  let t = tries.get(ip);
  if (!t || now > t.reset) { t = { n: 0, reset: now + 10 * 60 * 1000 }; tries.set(ip, t); }
  if (add) { t.n++; fails.n++; }
  return t.n > 5 || fails.n > 60;
}

app.get('/health', (req, res) => res.type('text').send('Divinity link server is running.'));
// If index.html (the Divinity app) sits next to this file, serve it at / so the game and the link API share one address
const INDEX = path.join(__dirname, 'index.html');
app.get('/', (req, res) => fs.existsSync(INDEX) ? res.sendFile(INDEX) : res.type('text').send('Divinity link server is running.'));

app.options('/api/div/redeem', cors);
app.post('/api/div/redeem', cors, async (req, res) => {
  if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many wrong codes. Wait a few minutes and try again.' });
  const code = String(req.body?.code || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Enter the 6-digit code from the bot.' });
  const now = new Date().toISOString();
  // Atomic: only one request can flip used_at from null, so a code works once
  const { data, error } = await sb.from('div_link_codes').update({ used_at: now })
    .eq('code', code).is('used_at', null).gt('expires_at', now).select('payload').maybeSingle();
  if (error) { console.error('redeem', error); return res.status(500).json({ error: 'Server error: ' + (error.message || 'database problem') }); }
  if (!data) { limited(req.ip, true); return res.status(400).json({ error: 'That code is wrong or expired. Send .div link to the bot for a new one.' }); }
  sb.from('div_link_codes').delete().eq('code', code).then(() => {}, () => {});   // not kept after use
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, hero: data.payload });
});

app.listen(process.env.PORT || 3000, () => console.log('Divinity link server running'));
