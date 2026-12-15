'use strict';
/* Lokal test: to "spillere" lager rom, joiner, starter, sender state/hit/killed/chat. Kjør: node test.js */
const { server } = require('./server');
const assert = require('assert');
const log = [];
function client(name) {
  return new Promise(res => {
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/ws');
    const c = { ws, msgs: [], name };
    ws.onmessage = e => { const m = JSON.parse(e.data); c.msgs.push(m); if (m.type === 'welcome') { c.id = m.id; res(c); } };
    c.send = o => ws.send(JSON.stringify(o));
    c.wait = async (type, ms = 1500) => { const t0 = Date.now(); for (;;) { const i = c.msgs.findIndex(m => m.type === type); if (i >= 0) return c.msgs.splice(i, 1)[0]; if (Date.now() - t0 > ms) throw new Error(name + ' ventet på ' + type); await new Promise(r => setTimeout(r, 10)); } };
  });
}
(async () => {
  await new Promise(r => server.listen(0, r));
  const a = await client('A'), b = await client('B');
  a.send({ type: 'hello', name: 'Alice', level: 3 }); b.send({ type: 'hello', name: 'Bob', level: 5 });
  a.send({ type: 'create_room', mode: 2 });
  const ru = await a.wait('room_update'); const code = ru.room.code;
  assert.strictEqual(code.length, 5); assert.strictEqual(ru.players[0].host, true); assert.strictEqual(ru.players[0].team, 'T');
  b.send({ type: 'join_room', code: code.toLowerCase() });
  const rb = await b.wait('room_update'); assert.strictEqual(rb.players.length, 2);
  assert.deepStrictEqual(rb.players.map(p => p.team).sort(), ['CT', 'T']);
  log.push('rom + join OK (' + code + ')');
  // start uten READY skal feile
  a.send({ type: 'start_match' }); const err = await a.wait('error'); assert(/READY/.test(err.message)); log.push('start uten READY avvist OK');
  // ikke-vert kan ikke starte
  b.send({ type: 'start_match' }); assert((await b.wait('error')).message.includes('vertten'));
  b.send({ type: 'ready', ready: true });
  await a.wait('room_update'); await a.wait('room_update');
  a.send({ type: 'start_match' });
  const ms = await a.wait('match_start'); const mb = await b.wait('match_start');
  assert.strictEqual(ms.seed, mb.seed); log.push('match_start med lik seed hos begge OK');
  // state
  a.send({ type: 'state', state: { x: 1.5, y: 0, z: 30, yaw: 0.3, hp: 100, alive: true, weapon: 'ak', kills: 0, deaths: 0 } });
  const st = await b.wait('state'); assert.strictEqual(st.id, a.id); assert.strictEqual(st.state.x, 1.5); log.push('state A->B OK');
  // hit mellom motstandere
  const aTeam = ru.players[0].team, bTeam = rb.players.find(p => p.id === b.id).team; assert.notStrictEqual(aTeam, bTeam);
  a.send({ type: 'hit', to: b.id, dmg: 27, head: true, wk: 'ak', wn: 'AK-47' });
  const h = await b.wait('hit'); assert.strictEqual(h.from, a.id); assert.strictEqual(h.dmg, 27); assert.strictEqual(h.head, true); log.push('hit A->B OK');
  b.send({ type: 'killed', killer: a.id, head: true, wk: 'ak', wn: 'AK-47' });
  const yk = await a.wait('you_killed'); assert.strictEqual(yk.victim, b.id); log.push('killed B->A OK');
  // juks: dmg over grense klemmes, hit mot seg selv ignoreres
  a.send({ type: 'hit', to: b.id, dmg: 99999 }); assert.strictEqual((await b.wait('hit')).dmg, 250);
  a.send({ type: 'hit', to: a.id, dmg: 10 }); a.send({ type: 'chat', text: 'hei' });
  assert.strictEqual((await b.wait('chat')).text, 'hei'); assert(!a.msgs.some(m => m.type === 'hit')); log.push('klemming/selv-hit/chat OK');
  // vert forlater -> B blir vert
  a.send({ type: 'leave_room' }); await a.wait('left_room');
  let after; do { after = await b.wait('room_update'); } while (after.players.length !== 1); assert.strictEqual(after.players.length, 1); assert.strictEqual(after.players[0].host, true); log.push('vert forlater -> ny vert OK');
  // ukjent rom
  a.send({ type: 'join_room', code: 'ZZZZZ' }); assert((await a.wait('error')).message.includes('Fant ikke')); log.push('ukjent rom avvist OK');
  // frakobling fjerner rommet
  b.ws.close(); await new Promise(r => setTimeout(r, 100)); assert.strictEqual(require('./server').rooms.size, 0); log.push('tomt rom slettes OK');
  console.log(log.join('\n')); console.log('ALLE TESTER BESTÅTT'); process.exit(0);
})().catch(e => { console.error('FEIL:', e.message); process.exit(1); });
