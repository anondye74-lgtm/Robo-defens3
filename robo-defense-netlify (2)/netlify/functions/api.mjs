import { getStore } from '@netlify/blobs';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

export const config = { path: '/api' };

const UNITS = 42;
const NAME = /^[A-Za-z0-9_]{3,10}$/;
const ID = /^[\w-]{36}$/;
const sha = s => createHash('sha256').update(String(s)).digest();
const reply = (data, status = 200) => Response.json(data, { status });
const fail = (error, status = 400) => reply({ error }, status);

// a set of units looks like {"0": 2, "16": 1}: unit number -> how many
const validUnits = u => u && typeof u === 'object' && !Array.isArray(u) &&
  Object.entries(u).every(([i, n]) => /^\d+$/.test(i) && +i < UNITS && Number.isInteger(n) && n > 0 && n <= 999);

export default async req => {
  if (req.method !== 'POST') return fail('POST only', 405);
  let b;
  try { b = await req.json(); } catch { return fail('Bad request'); }
  if (!b || typeof b !== 'object') return fail('Bad request');
  const store = getStore({ name: 'robo-defense', consistency: 'strong' });
  const read = key => store.get(key, { type: 'json' });
  const readAll = async prefix => {
    const { blobs } = await store.list({ prefix });
    return (await Promise.all(blobs.slice(0, 100).map(x => read(x.key)))).filter(Boolean);
  };
  const mail = (to, id, data) => store.setJSON(`gift/${to}/${id}`, { id, ...data });
  const name = String(b.name ?? '');
  const me = name.toLowerCase(); // Bob and bob are the same name

  if (b.action === 'players' || b.action === 'give') {
    // ignore stray spaces picked up when copying and pasting
    const secret = (process.env.ADMIN_PASSWORD ?? '').trim();
    if (!secret) return fail("The server can't see ADMIN_PASSWORD. Check the key name and that Functions can use it, then redeploy.", 500);
    if (secret.length < 12) return fail(`The server sees only ${secret.length} characters in ADMIN_PASSWORD. It needs 12.`, 500);
    if (!timingSafeEqual(sha(String(b.password ?? '').trim()), sha(secret))) {
      await new Promise(r => setTimeout(r, 1000));
      return fail('Wrong admin password', 403);
    }
    if (b.action === 'players') {
      const { blobs } = await store.list({ prefix: 'player/' });
      return reply({ players: blobs.map(x => x.key.slice(7)) });
    }
    const amount = Number(b.amount);
    const unit = b.currency === 'unit';
    if (unit && !(Number.isInteger(b.unit) && b.unit >= 0 && b.unit < UNITS)) return fail('Pick a unit');
    if (!unit && !['coins', 'gc', 'cc'].includes(b.currency)) return fail('Pick a currency');
    if (!Number.isInteger(amount) || amount < 1 || amount > 1000000) return fail('Amount must be 1 to 1,000,000');
    const player = NAME.test(name) && await read('player/' + me);
    if (!player) return fail('No player with that name', 404);
    await mail(me, randomUUID(), unit ? { add: { [b.unit]: amount }, note: 'You were sent a unit!' } : { currency: b.currency, amount });
    return reply({ name: player.name });
  }

  if (!NAME.test(name)) return fail('Use 3 to 10 letters, numbers or _');
  if (typeof b.token !== 'string' || b.token.length < 20) return fail('Bad request');
  const hash = sha(b.token).toString('hex');
  if (b.action === 'join') {
    // onlyIfNew: if two people claim a name at once, only one wins
    await store.setJSON('player/' + me, { name, hash }, { onlyIfNew: true });
  }
  const player = await read('player/' + me);
  if (!player || player.hash !== hash) {
    return fail(b.action === 'join' ? 'That username is taken' : 'Unknown player', 403);
  }
  if (b.action === 'join') return reply({ name: player.name });

  if (b.action === 'check') {
    if (validUnits(b.inv)) await store.setJSON('inv/' + me, b.inv);
    const ack = Array.isArray(b.ack) ? b.ack.slice(0, 100) : [];
    await Promise.all(ack.filter(id => ID.test(id)).map(id => store.delete(`gift/${me}/${id}`)));
    const trades = await readAll('trade/');
    return reply({
      gifts: await readAll(`gift/${me}/`),
      trades: trades.filter(t => t.from.toLowerCase() === me || t.to.toLowerCase() === me),
    });
  }

  if (b.action === 'score') {
    const wave = Number(b.wave);
    if (!Number.isInteger(wave) || wave < 1 || wave > 999) return fail('Bad score');
    const old = await read('score/' + me);
    if (!old || wave > old.wave) await store.setJSON('score/' + me, { name: player.name, wave });
    return reply({ ok: true });
  }

  if (b.action === 'board') {
    const all = await readAll('score/');
    return reply({ top: all.sort((x, y) => y.wave - x.wave).slice(0, 10) });
  }

  if (b.action === 'look') {
    const other = String(b.other ?? '').toLowerCase();
    const them = NAME.test(other) && await read('player/' + other);
    if (!them) return fail('No player with that name', 404);
    if (other === me) return fail("You can't trade with yourself");
    return reply({ name: them.name, inv: (await read('inv/' + other)) ?? {} });
  }

  if (b.action === 'offer') {
    const { id, give, want } = b;
    const to = String(b.to ?? '').toLowerCase();
    if (!ID.test(id) || !validUnits(give) || !validUnits(want)) return fail('Bad trade');
    if (!Object.keys(give).length && !Object.keys(want).length) return fail('Pick at least one unit');
    // a retry of an offer that already arrived must not create it again
    if (await read('done/' + id) || await read('trade/' + id)) return reply({ ok: true });
    const them = NAME.test(to) && to !== me && await read('player/' + to);
    if (!them) return fail('No player with that name', 404);
    const open = await readAll('trade/');
    if (open.filter(t => t.from.toLowerCase() === me).length >= 10) return fail('You already have 10 trades waiting');
    await store.setJSON('trade/' + id, { id, from: player.name, to: them.name, give, want }, { onlyIfNew: true });
    return reply({ ok: true });
  }

  if (b.action === 'answer') {
    const trade = ID.test(b.id) && await read('trade/' + b.id);
    if (!trade) return fail('That trade is gone', 404);
    const from = trade.from.toLowerCase(), to = trade.to.toLowerCase();
    const allowed = me === to ? ['accept', 'decline'] : me === from ? ['cancel'] : [];
    if (!allowed.includes(b.answer)) return fail('Not your trade', 403);
    // only the first answer counts, so a trade can't be accepted and cancelled at once
    const { modified } = await store.setJSON('done/' + trade.id, { answer: b.answer }, { onlyIfNew: true });
    if (!modified) return fail('That trade was already answered', 409);
    if (b.answer === 'accept') {
      await mail(to, trade.id, { add: trade.give, remove: trade.want, note: `Trade with ${trade.from} done!` });
      await mail(from, trade.id, { add: trade.want, note: `${trade.to} accepted your trade!` });
    } else {
      await mail(from, trade.id, { add: trade.give, note: `Trade with ${trade.to} ${b.answer === 'cancel' ? 'cancelled' : 'declined'}. Your units are back.` });
    }
    await store.delete('trade/' + trade.id);
    return reply({ ok: true });
  }
  return fail('Unknown action');
};
