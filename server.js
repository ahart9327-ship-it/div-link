// Divinity app link server: turns a 6-digit code from the bot (.div link) into the hero save.
// Needs env vars: DIV_SUPABASE_URL, DIV_SUPABASE_KEY (service_role key). Must be the SAME Supabase project the bot uses for links.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');

const url = process.env.DIV_SUPABASE_URL || process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.DIV_SUPABASE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) console.error('Missing DIV_SUPABASE_URL / DIV_SUPABASE_KEY');
const sb = createClient(url || 'http://missing', key || 'missing', { auth: { persistSession: false }, realtime: { transport: require('ws') } });

const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '4mb' }));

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


// App -> WhatsApp: the app sends its hero; the player then sends .div sync to the bot to apply it.
const lastPush = new Map();
app.options('/api/div/push', cors);
app.post('/api/div/push', cors, async (req, res) => {
  const { jid, token, hero } = req.body || {};
  if (!jid || !token || !hero?.data || typeof hero.data !== 'object') return res.status(400).json({ error: 'Link your WhatsApp hero first (Hero > Link WhatsApp hero).' });
  if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
  if (Date.now() - (lastPush.get(jid) || 0) < 10000) return res.status(429).json({ error: 'Wait 10 seconds between sends.' });
  const { data: row, error } = await sb.from('div_sync').select('token_hash').eq('jid', String(jid)).maybeSingle();
  if (error) { console.error('push', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
  const a = Buffer.from(row?.token_hash || ''), b = Buffer.from(sha(token));
  if (!row || a.length !== b.length || !crypto.timingSafeEqual(a, b)) { limited(req.ip, true); return res.status(403).json({ error: 'This app is no longer linked. Send .div link to the bot and link again.' }); }
  const hp = { name: hero.name, level: hero.level, floor: hero.floor, gold: hero.gold, data: hero.data, pid: clean(hero.pid, 40) || null, auto: !!hero.auto, baseRev: hero.baseRev == null ? null : Math.floor(Number(hero.baseRev)) || 0 };
  if (JSON.stringify(hp).length > 900000) return res.status(413).json({ error: 'Save is too big.' });
  lastPush.set(jid, Date.now());
  const { error: e2 } = await sb.from('div_sync').update({ push: hp, pushed_at: new Date().toISOString() }).eq('jid', String(jid));
  if (e2) { console.error('push save', e2); return res.status(500).json({ error: 'Server error: ' + e2.message }); }
  res.json({ ok: true });
});


// ---- Shared world chat (app <-> app). Reading is open; sending needs a linked hero (same token as /push). ----
const chatLast = new Map();
let chatSends = 0;
const MUTED = new Set(String(process.env.DIV_CHAT_MUTED || '').split(',').map((x) => x.trim()).filter(Boolean));   // jids, comma separated
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;   // half characters break the database JSON
const clean = (s, n, plain) => Array.from((plain ? String(s || '').normalize('NFKC') : String(s || '')).replace(LONE, '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, n).join('');
const muteCache = new Map();
async function isMuted(jid) {
  if (MUTED.has(String(jid))) return true;
  const c = muteCache.get(jid);
  if (c && Date.now() - c.at < 30000) return c.m;
  let m = false;
  try { const { data } = await sb.from('div_mutes').select('until').eq('jid', String(jid)).maybeSingle(); m = !!data && (!data.until || new Date(data.until).getTime() > Date.now()); } catch (e) { console.error('mute check', e?.message || e); }
  muteCache.set(jid, { m, at: Date.now() });
  return m;
}
const authCache = new Map();   // remember a good login for a minute (the duel screen asks every 2 seconds)
async function authed(jid, token) {
  if (!jid || !token) return false;
  const key = String(jid) + ':' + sha(token), hit = authCache.get(key);
  if (hit && Date.now() - hit < 60000) return true;
  const { data: row, error } = await sb.from('div_sync').select('token_hash').eq('jid', String(jid)).maybeSingle();
  if (error) throw error;
  const a = Buffer.from(row?.token_hash || ''), b = Buffer.from(sha(token));
  const ok = !!row && a.length === b.length && crypto.timingSafeEqual(a, b);
  if (ok) authCache.set(key, Date.now());
  return ok;
}

app.options('/api/div/chat/send', cors);
app.post('/api/div/chat/send', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {};
    const text = clean(req.body?.text, 200), name = clean(req.body?.name, 24, true) || 'Hunter';
    if (!text) return res.status(400).json({ error: 'Type a message first.' });
    if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!(await authed(jid, token))) { limited(req.ip, true); return res.status(403).json({ error: 'Link your WhatsApp hero first (Hero > Link WhatsApp hero).' }); }
    if (await isMuted(jid)) return res.status(403).json({ error: 'You are muted in world chat.' });
    if (Date.now() - (chatLast.get(jid) || 0) < 2000) return res.status(429).json({ error: 'Slow down a little.' });
    chatLast.set(jid, Date.now());
    const { data, error } = await sb.from('div_chat').insert({ jid: String(jid), name, text }).select('id').single();
    if (error) { console.error('chat send', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
    if (++chatSends % 50 === 0) sb.from('div_chat').delete().lt('id', data.id - 500).then(() => {}, () => {});   // keep about the last 500
    res.json({ ok: true, id: data.id });
  } catch (e) { console.error('chat send', e); res.status(500).json({ error: 'Server error.' }); }
});

app.options('/api/div/chat/report', cors);
app.post('/api/div/chat/report', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {}, id = parseInt(req.body?.id, 10);
    if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!id || !(await authed(jid, token))) { limited(req.ip, true); return res.status(403).json({ error: 'Link your WhatsApp hero first.' }); }
    const { data: msg } = await sb.from('div_chat').select('jid').eq('id', id).maybeSingle();
    if (!msg) return res.status(404).json({ error: 'That message is gone.' });
    if (msg.jid === String(jid)) return res.status(400).json({ error: 'That is your own message.' });
    const { error } = await sb.from('div_reports').upsert({ msg_id: id, reporter: String(jid) });
    if (error) { console.error('report', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
    res.json({ ok: true });
  } catch (e) { console.error('report', e); res.status(500).json({ error: 'Server error.' }); }
});

app.options('/api/div/chat/list', cors);
app.post('/api/div/chat/list', cors, async (req, res) => {
  try {
    const after = Math.max(0, parseInt(req.body?.after, 10) || 0), me = req.body?.jid ? String(req.body.jid) : null;
    let q = sb.from('div_chat').select('id,jid,name,text,ts');
    q = after ? q.gt('id', after).order('id', { ascending: true }).limit(100) : q.order('id', { ascending: false }).limit(60);
    const { data, error } = await q;
    if (error) { console.error('chat list', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
    const rows = (after ? data : data.reverse()).map((r) => ({ id: r.id, n: r.name, t: r.text, ts: new Date(r.ts).getTime(), u: sha(r.jid).slice(0, 10), me: r.jid === me }));
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, msgs: rows });
  } catch (e) { console.error('chat list', e); res.status(500).json({ error: 'Server error.' }); }
});

// ---- Live leaderboards: the bot pushes top-100 snapshots into div_board; the app reads them here ----
app.options('/api/div/board', cors);
app.post('/api/div/board', cors, async (req, res) => {
  try {
    const kind = req.body?.kind === 'pvp' ? 'pvp' : 'tower';
    const me = req.body?.jid ? sha(String(req.body.jid)).slice(0, 10) : null;
    const { data, error } = await sb.from('div_board').select('rows,updated_at').eq('key', kind).maybeSingle();
    if (error) { console.error('board', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
    const rows = (data?.rows || []).map((r, i) => ({ ...r, pos: i + 1, me: !!me && r.u === me, u: undefined }));
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, kind, rows, updated: data?.updated_at || null });
  } catch (e) { console.error('board', e); res.status(500).json({ error: 'Server error.' }); }
});

// ---- Live market, hunter search and orders (the bot does the real work; see bot snapshotMarket / runOrder) ----
const meId = (jid) => (jid ? sha(String(jid)).slice(0, 10) : null);
async function boardRows(key) {
  const { data, error } = await sb.from('div_board').select('rows,updated_at').eq('key', key).maybeSingle();
  if (error) throw error;
  return { rows: data?.rows || [], updated: data?.updated_at || null };
}
app.options('/api/div/market', cors);
app.post('/api/div/market', cors, async (req, res) => {
  try {
    const me = meId(req.body?.jid), b = await boardRows('market');
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, updated: b.updated, rows: b.rows.filter((r) => r.exp > Date.now()).map((r) => ({ ...r, mine: !!me && r.su === me, su: undefined })) });
  } catch (e) { console.error('market', e); res.status(500).json({ error: 'Server error.' }); }
});

app.options('/api/div/hunters', cors);
app.post('/api/div/hunters', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {};
    if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!(await authed(jid, token))) { limited(req.ip, true); return res.status(403).json({ error: 'Link your WhatsApp hero first.' }); }
    const q = clean(req.body?.q, 24, true).toLowerCase(), me = meId(jid), b = await boardRows('hunters');
    const rows = b.rows.filter((r) => r.u !== me && (!q || String(r.name).normalize('NFKC').toLowerCase().includes(q))).sort((a, c) => c.level - a.level).slice(0, 15);
    res.json({ ok: true, rows });
  } catch (e) { console.error('hunters', e); res.status(500).json({ error: 'Server error.' }); }
});

const orderLast = new Map();
app.options('/api/div/order', cors);
app.post('/api/div/order', cors, async (req, res) => {
  try {
    const { jid, token, kind } = req.body || {};
    if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!(await authed(jid, token))) { limited(req.ip, true); return res.status(403).json({ error: 'Link your WhatsApp hero first (Hero > Link WhatsApp hero).' }); }
    let payload;
    if (kind === 'buy') {
      const lid = String(req.body.lid || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (!lid) return res.status(400).json({ error: 'No listing chosen.' });
      payload = { lid };
    } else if (kind === 'gift') {
      const to = String(req.body.to || '').replace(/[^a-f0-9]/g, '').slice(0, 10), amount = Math.floor(Number(req.body.amount));
      if (to.length !== 10) return res.status(400).json({ error: 'Choose a hunter first.' });
      if (!Number.isFinite(amount) || amount < 100 || amount > 500000) return res.status(400).json({ error: 'A gift is 100 to 500,000 gold.' });
      payload = { to, amount, msg: clean(req.body.msg, 80) };
    } else if (kind === 'cmd') {
      const text = clean(req.body.text, 200);
      if (!/^[a-z]/i.test(text)) return res.status(400).json({ error: 'Bad command.' });
      payload = { text };
    } else if (kind === 'duel') {
      const to = String(req.body.to || '').replace(/[^a-f0-9]/g, '').slice(0, 10), bet = Math.floor(Number(req.body.bet)) || 0;
      if (to.length !== 10) return res.status(400).json({ error: 'Choose a hunter first.' });
      if (bet < 0 || bet > 1000000000) return res.status(400).json({ error: 'Bad bet.' });
      payload = { to, bet };
    } else if (kind === 'duelaccept' || kind === 'dueldecline') {
      payload = {};
    } else if (kind === 'duelact') {
      const act = String(req.body.act || '');
      if (!['attack', 'skill', 'guard', 'forfeit'].includes(act)) return res.status(400).json({ error: 'Unknown move.' });
      payload = { act, arg: clean(req.body.arg, 30) };
    } else if (kind === 'pull' || kind === 'sellables') {
      payload = {};
    } else if (kind === 'sell') {
      const k = String(req.body.k || ''), ref = clean(req.body.ref, 60), qty = Math.floor(Number(req.body.qty)) || 1, price = Math.floor(Number(req.body.price));
      if (!['gear', 'mat', 'potion'].includes(k) || !ref) return res.status(400).json({ error: 'Choose an item first.' });
      if (qty < 1 || qty > 99999) return res.status(400).json({ error: 'Bad quantity.' });
      if (!Number.isFinite(price) || price < 10 || price > 1000000000) return res.status(400).json({ error: 'Price must be 10 to 1,000,000,000 gold.' });
      payload = { k, ref, qty, price };
    } else if (kind === 'cancel') {
      const lid = String(req.body.lid || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (!lid) return res.status(400).json({ error: 'No listing chosen.' });
      payload = { lid };
    } else return res.status(400).json({ error: 'Unknown order.' });
    if (Date.now() - (orderLast.get(jid) || 0) < 700) return res.status(429).json({ error: 'Slow down a little.' });
    orderLast.set(jid, Date.now());
    const { count } = await sb.from('div_orders').select('id', { count: 'exact', head: true }).eq('jid', String(jid)).in('status', ['pending', 'working']);
    if ((count || 0) >= 3) return res.status(429).json({ error: 'You already have orders waiting for the bot.' });
    const { data, error } = await sb.from('div_orders').insert({ jid: String(jid), kind, payload }).select('id').single();
    if (error) { console.error('order', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
    res.json({ ok: true, id: data.id });
  } catch (e) { console.error('order', e); res.status(500).json({ error: 'Server error.' }); }
});
app.options('/api/div/order/status', cors);
app.post('/api/div/order/status', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {}, id = parseInt(req.body?.id, 10);
    if (!id || !(await authed(jid, token))) return res.status(403).json({ error: 'Not linked.' });
    const { data, error } = await sb.from('div_orders').select('status,result').eq('id', id).eq('jid', String(jid)).maybeSingle();
    if (error || !data) return res.status(404).json({ error: 'Order not found.' });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: data.status, result: data.status === 'done' ? data.result : null });
  } catch (e) { console.error('order status', e); res.status(500).json({ error: 'Server error.' }); }
});

// ---- Cloud backup of the app hero (owner = the linked WhatsApp hero) ----
const bkLast = new Map();
app.options('/api/div/backup/save', cors);
app.post('/api/div/backup/save', cors, async (req, res) => {
  try {
    const { jid, token, hero } = req.body || {};
    if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!(await authed(jid, token))) { limited(req.ip, true); return res.status(403).json({ error: 'Link your WhatsApp hero first.' }); }
    if (!hero || typeof hero !== 'object' || !hero.data || typeof hero.data !== 'object') return res.status(400).json({ error: 'Nothing to back up.' });
    if (JSON.stringify(hero).length > 3500000) return res.status(413).json({ error: 'Hero is too big to back up.' });
    if (Date.now() - (bkLast.get(jid) || 0) < 20000) return res.status(429).json({ error: 'Wait a few seconds between backups.' });
    bkLast.set(jid, Date.now());
    const row = { jid: String(jid), name: clean(hero.name, 24, true) || 'Hunter', level: Math.floor(Number(hero.level)) || 1, floor: Math.floor(Number(hero.floor)) || 1, gold: Math.max(0, Math.floor(Number(hero.gold)) || 0), hero, saved_at: new Date().toISOString() };
    const { error } = await sb.from('div_backup').upsert(row);
    if (error) { console.error('backup save', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
    res.json({ ok: true, saved_at: row.saved_at });
  } catch (e) { console.error('backup save', e); res.status(500).json({ error: 'Server error.' }); }
});
app.options('/api/div/backup/info', cors);
app.post('/api/div/backup/info', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {};
    if (!(await authed(jid, token))) return res.status(403).json({ error: 'Link your WhatsApp hero first.' });
    const { data, error } = await sb.from('div_backup').select('name,level,floor,gold,saved_at').eq('jid', String(jid)).maybeSingle();
    if (error) return res.status(500).json({ error: 'Server error: ' + error.message });
    res.json({ ok: true, backup: data || null });
  } catch (e) { console.error('backup info', e); res.status(500).json({ error: 'Server error.' }); }
});
app.options('/api/div/backup/load', cors);
app.post('/api/div/backup/load', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {};
    if (!(await authed(jid, token))) return res.status(403).json({ error: 'Link your WhatsApp hero first.' });
    const { data, error } = await sb.from('div_backup').select('hero').eq('jid', String(jid)).maybeSingle();
    if (error) return res.status(500).json({ error: 'Server error: ' + error.message });
    if (!data) return res.status(404).json({ error: 'No cloud backup yet.' });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, hero: data.hero });
  } catch (e) { console.error('backup load', e); res.status(500).json({ error: 'Server error.' }); }
});

// ---- Live duel snapshot (the bot writes it after every move) ----
app.options('/api/div/duel/state', cors);
app.post('/api/div/duel/state', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {};
    if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!(await authed(jid, token))) { limited(req.ip, true); return res.status(403).json({ error: 'Link your WhatsApp hero first.' }); }
    const { data, error } = await sb.from('div_duel').select('data').eq('jid', String(jid)).maybeSingle();
    if (error) return res.status(500).json({ error: 'Server error: ' + error.message });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, data: data?.data || {} });
  } catch (e) { console.error('duel state', e); res.status(500).json({ error: 'Server error.' }); }
});

// ---- Automatic two-way sync: tiny "has the WhatsApp hero changed?" check, and "start a hero from the app" claims ----
app.options('/api/div/hero/rev', cors);
app.post('/api/div/hero/rev', cors, async (req, res) => {
  try {
    const { jid, token } = req.body || {};
    if (limited(req.ip, false)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!(await authed(jid, token))) { limited(req.ip, true); return res.status(403).json({ error: 'Link your WhatsApp hero first.' }); }
    const { data, error } = await sb.from('div_hero').select('rev,push_pid,push_status,push_note,push_rev').eq('jid', String(jid)).maybeSingle();
    if (error) return res.status(500).json({ error: 'Server error: ' + error.message });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, rev: Number(data?.rev) || 0, push: data?.push_pid ? { pid: data.push_pid, status: data.push_status, note: data.push_note, rev: Number(data.push_rev) || 0 } : null });
  } catch (e) { console.error('hero rev', e); res.status(500).json({ error: 'Server error.' }); }
});

const claimStarts = new Map();
app.options('/api/div/claim/start', cors);
app.post('/api/div/claim/start', cors, async (req, res) => {
  try {
    const hero = req.body?.hero, token = String(req.body?.token || '');
    const hits = (claimStarts.get(req.ip) || []).filter((t) => Date.now() - t < 600000);
    if (hits.length >= 6) return res.status(429).json({ error: 'Too many codes. Wait a few minutes.' });
    if (!/^[a-f0-9]{32,64}$/.test(token)) return res.status(400).json({ error: 'Bad request.' });
    if (!hero || typeof hero.data !== 'object' || !hero.data) return res.status(400).json({ error: 'No hero to send.' });
    const payload = { name: clean(hero.name, 32, false) || 'Hunter', level: hero.level, floor: hero.floor, gold: hero.gold, data: hero.data };
    if (JSON.stringify(payload).length > 900000) return res.status(413).json({ error: 'Save is too big.' });
    claimStarts.set(req.ip, [...hits, Date.now()]);
    sb.from('div_claims').delete().lt('expires_at', new Date(Date.now() - 3600000).toISOString()).then(() => {}, () => {});
    for (let i = 0; i < 6; i++) {
      const code = String(crypto.randomInt(100000, 1000000));
      const { error } = await sb.from('div_claims').insert({ code, payload, token_hash: sha(token), expires_at: new Date(Date.now() + 600000).toISOString() });
      if (!error) return res.json({ ok: true, code });
      if (error.code !== '23505') { console.error('claim start', error); return res.status(500).json({ error: 'Server error: ' + error.message }); }
    }
    res.status(500).json({ error: 'Could not make a code. Try again.' });
  } catch (e) { console.error('claim start', e); res.status(500).json({ error: 'Server error.' }); }
});
app.options('/api/div/claim/status', cors);
app.post('/api/div/claim/status', cors, async (req, res) => {
  try {
    const code = String(req.body?.code || '').replace(/\D/g, ''), token = String(req.body?.token || '');
    if (!/^\d{6}$/.test(code) || !token) return res.status(400).json({ error: 'Bad request.' });
    const { data, error } = await sb.from('div_claims').select('status,jid,note,rev,token_hash,expires_at').eq('code', code).maybeSingle();
    if (error) return res.status(500).json({ error: 'Server error: ' + error.message });
    const a = Buffer.from(data?.token_hash || ''), b = Buffer.from(sha(token));
    if (!data || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(404).json({ error: 'Code not found.' });
    const status = data.status === 'pending' && new Date(data.expires_at) < new Date() ? 'expired' : data.status;
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status, jid: status === 'claimed' ? data.jid : undefined, rev: Number(data.rev) || 0, note: data.note });
  } catch (e) { console.error('claim status', e); res.status(500).json({ error: 'Server error.' }); }
});

app.get('/health', (req, res) => res.type('text').send('Divinity link server is running.'));
// If index.html (the Divinity app) sits next to this file, serve it at / so the game and the link API share one address
// app icon, manifest and service worker (this is what makes "Install app" and the Divinity icon work)
const APP_FILES = { 'manifest.webmanifest': 'application/manifest+json', 'sw.js': 'text/javascript', 'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'icon-maskable-512.png': 'image/png', 'apple-touch-icon.png': 'image/png', 'favicon-32.png': 'image/png' };
for (const [f, type] of Object.entries(APP_FILES)) {
  app.get('/' + f, (req, res) => {
    const fp = path.join(__dirname, f);
    if (!fs.existsSync(fp)) return res.status(404).end();
    res.type(type).set('Cache-Control', f === 'sw.js' || f.endsWith('.webmanifest') ? 'no-cache' : 'public, max-age=86400').sendFile(fp);
  });
}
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
    .eq('code', code).is('used_at', null).gt('expires_at', now).select('payload,jid').maybeSingle();
  if (error) { console.error('redeem', error); return res.status(500).json({ error: 'Server error: ' + (error.message || 'database problem') }); }
  if (!data) { limited(req.ip, true); return res.status(400).json({ error: 'That code is wrong or expired. Send .div link to the bot for a new one.' }); }
  sb.from('div_link_codes').delete().eq('code', code).then(() => {}, () => {});   // not kept after use
  // New app link: fresh sync token (the old one stops working). Only its hash is stored.
  const token = crypto.randomBytes(24).toString('hex');
  const { error: e2 } = await sb.from('div_sync').upsert({ jid: data.jid, token_hash: sha(token), push: null, pushed_at: null });
  if (e2) { console.error('sync token', e2); return res.status(500).json({ error: 'Server error: ' + e2.message }); }
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, hero: data.payload, jid: data.jid, token });
});

app.listen(process.env.PORT || 3000, () => console.log('Divinity link server running'));
