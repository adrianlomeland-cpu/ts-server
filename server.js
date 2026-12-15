'use strict';
/*
 * Tactical Strike – rom-server (venner i private rom)
 * Ingen eksterne pakker: bruker bare Node.js (v18+). Start: node server.js
 *
 * Miljøvariabler:
 *   PORT             (standard 3030)
 *   ALLOWED_ORIGINS  kommaseparert liste, f.eks. "https://www.crazygames.com,https://minside.no"
 *                    (tom = alle opprinnelser tillatt, bare for lokal testing)
 *
 * VIKTIG: Dette er en "relay": serveren holder rom, lag og sender meldinger videre.
 * Skade og posisjon avgjøres av spillernes nettlesere, så en spiller som endrer koden
 * sin kan jukse. Det er greit for venner, men ikke trygt for offentlig/ranked spilling.
 */
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3030;
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 16 * 1024;
const MAX_CLIENTS = 500;
const MAX_ROOMS = 200;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const clients = new Map(); // id -> client
const rooms = new Map();   // code -> room

/* ------------------------------ WebSocket (RFC 6455) ------------------------------ */
function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function frame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

class Client {
  constructor(socket) {
    this.socket = socket;
    this.id = crypto.randomBytes(8).toString('hex');
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    this.name = 'Player';
    this.level = 1;
    this.room = null;
    this.team = 'T';
    this.ready = false;
    this.alive = true;
    this.tokens = 120;      // enkel flomsperre
    this.lastRefill = Date.now();
    this.lastPong = Date.now();
    this.closed = false;
  }
  sendJSON(obj) {
    if (this.closed || this.socket.destroyed) return;
    try { this.socket.write(frame(0x1, Buffer.from(JSON.stringify(obj)))); } catch (e) { /* ignorer */ }
  }
  close(code = 1000) {
    if (this.closed) return;
    try { const p = Buffer.alloc(2); p.writeUInt16BE(code, 0); this.socket.write(frame(0x8, p)); } catch (e) { /* ignorer */ }
    this.socket.end();
  }
  allow() {
    const now = Date.now();
    this.tokens = Math.min(120, this.tokens + (now - this.lastRefill) / 1000 * 80);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
  feed(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (!masked) return this.close(1002);            // klienter MÅ maskere
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) return this.close(1009);
        len = Number(big); off = 10;
      }
      if (len > MAX_PAYLOAD) return this.close(1009);
      if (this.buf.length < off + 4 + len) return;
      this.lastPong = Date.now();
      const mask = this.buf.subarray(off, off + 4);
      const data = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);

      if (opcode === 0x8) { this.close(1000); return; }
      if (opcode === 0x9) { try { this.socket.write(frame(0xA, data)); } catch (e) { /* ignorer */ } continue; }
      if (opcode === 0xA) { this.lastPong = Date.now(); continue; }
      if (opcode === 0x1 || opcode === 0x2) { this.fragments = [data]; this.fragOpcode = opcode; }
      else if (opcode === 0x0) { this.fragments.push(data); }
      else { return this.close(1002); }
      if (this.fragments.reduce((n, f) => n + f.length, 0) > MAX_PAYLOAD) return this.close(1009);
      if (fin) {
        const whole = Buffer.concat(this.fragments);
        this.fragments = [];
        if (this.fragOpcode === 0x1) onText(this, whole.toString('utf8'));
      }
    }
  }
}

/* ------------------------------ Hjelpefunksjoner ------------------------------ */
const num = (v, lo, hi, d = 0) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const cleanName = s => String(s || 'Player').replace(/[^\p{L}\p{N}_\- ]/gu, '').trim().slice(0, 16) || 'Player';
const cleanText = s => String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);

function newCode() {
  for (let n = 0; n < 50; n++) {
    let c = '';
    for (let i = 0; i < 5; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
const maxPlayers = room => Math.min(12, room.mode * 2);
function playerList(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, level: p.level, team: p.team, ready: p.ready, host: p.id === room.hostId
  }));
}
function broadcast(room, obj, exceptId) {
  for (const p of room.players.values()) if (p.id !== exceptId) p.sendJSON(obj);
}
function roomUpdate(room) {
  broadcast(room, { type: 'room_update', room: { code: room.code, mode: room.mode }, players: playerList(room) });
}
function balancedTeam(room) {
  let t = 0, ct = 0;
  for (const p of room.players.values()) p.team === 'T' ? t++ : ct++;
  return t <= ct ? 'T' : 'CT';
}
function joinRoom(c, room) {
  c.room = room; c.ready = false; c.team = balancedTeam(room);
  room.players.set(c.id, c);
}
function leaveRoom(c, notify = true) {
  const room = c.room;
  if (!room) return;
  room.players.delete(c.id);
  c.room = null; c.ready = false;
  if (notify) c.sendJSON({ type: 'left_room' });
  if (room.players.size === 0) { rooms.delete(room.code); return; }
  if (room.hostId === c.id) room.hostId = room.players.keys().next().value;
  roomUpdate(room);
}

/* ------------------------------ Meldinger ------------------------------ */
function onText(c, text) {
  if (!c.allow()) { c.sendJSON({ type: 'error', message: 'For mange meldinger.' }); return c.close(1008); }
  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
  const room = c.room;

  switch (m.type) {
    case 'hello':
      c.name = cleanName(m.name); c.level = num(m.level, 1, 999, 1);
      if (room) roomUpdate(room);
      break;

    case 'create_room': {
      if (room) return c.sendJSON({ type: 'error', message: 'Du er allerede i et rom.' });
      if (rooms.size >= MAX_ROOMS) return c.sendJSON({ type: 'error', message: 'Serveren er full. Prøv igjen senere.' });
      const code = newCode();
      if (!code) return c.sendJSON({ type: 'error', message: 'Kunne ikke lage rom.' });
      const r = { code, mode: Math.round(num(m.mode, 1, 6, 5)), hostId: c.id, players: new Map() };
      rooms.set(code, r);
      joinRoom(c, r);
      roomUpdate(r);
      break;
    }

    case 'join_room': {
      if (room) return c.sendJSON({ type: 'error', message: 'Du er allerede i et rom.' });
      const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
      const r = rooms.get(code);
      if (!r) return c.sendJSON({ type: 'error', message: 'Fant ikke rommet ' + (code || '') + '.' });
      if (r.players.size >= maxPlayers(r)) return c.sendJSON({ type: 'error', message: 'Rommet er fullt.' });
      joinRoom(c, r);
      roomUpdate(r);
      break;
    }

    case 'leave_room': leaveRoom(c); break;

    case 'ready':
      if (!room) return;
      c.ready = !!m.ready;
      roomUpdate(room);
      break;

    case 'mode':
      if (!room || room.hostId !== c.id) return;
      room.mode = Math.round(num(m.mode, 1, 6, room.mode));
      roomUpdate(room);
      break;

    case 'start_match': {
      if (!room) return;
      if (room.hostId !== c.id) return c.sendJSON({ type: 'error', message: 'Bare vertten kan starte kampen.' });
      const list = [...room.players.values()];
      if (list.length < 2) return c.sendJSON({ type: 'error', message: 'Du trenger minst 2 spillere.' });
      const nT = list.filter(p => p.team === 'T').length;
      if (nT === 0 || nT === list.length) return c.sendJSON({ type: 'error', message: 'Begge lagene trenger minst én spiller.' });
      const notReady = list.filter(p => p.id !== room.hostId && !p.ready);
      if (notReady.length) return c.sendJSON({ type: 'error', message: 'Alle må trykke READY først (' + notReady.map(p => p.name).join(', ') + ').' });
      broadcast(room, {
        type: 'match_start', room: { code: room.code, mode: room.mode },
        players: playerList(room), mode: room.mode, seed: crypto.randomInt(0, 1000000)
      });
      break;
    }

    case 'state': {
      if (!room || !m.state || typeof m.state !== 'object') return;
      const s = m.state;
      broadcast(room, {
        type: 'state', id: c.id,
        state: {
          x: num(s.x, -500, 500), y: num(s.y, -50, 100), z: num(s.z, -500, 500),
          yaw: num(s.yaw, -1000, 1000), hp: num(s.hp, 0, 200), alive: s.alive !== false,
          weapon: String(s.weapon || '').slice(0, 16), kills: num(s.kills, 0, 9999), deaths: num(s.deaths, 0, 9999),
          team: c.team
        }
      }, c.id);
      break;
    }

    case 'hit': {      // skytter -> offer (skaden regnes ut hos offeret)
      if (!room) return;
      const to = room.players.get(String(m.to));
      if (!to || to.id === c.id || to.team === c.team) return;
      to.sendJSON({ type: 'hit', from: c.id, dmg: num(m.dmg, 0, 250), head: !!m.head, wk: String(m.wk || '').slice(0, 16), wn: String(m.wn || '').slice(0, 24) });
      break;
    }

    case 'killed': {   // offer -> morder ("du drepte ...")
      if (!room) return;
      const killer = room.players.get(String(m.killer));
      if (!killer || killer.id === c.id || killer.team === c.team) return;
      killer.sendJSON({ type: 'you_killed', victim: c.id, name: c.name, head: !!m.head, wk: String(m.wk || '').slice(0, 16), wn: String(m.wn || '').slice(0, 24) });
      break;
    }

    case 'chat': {
      if (!room) return;
      const text = cleanText(m.text);
      if (text) broadcast(room, { type: 'chat', name: c.name, text });
      break;
    }
    default: break;
  }
}

/* ------------------------------ HTTP + upgrade ------------------------------ */
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, clients: clients.size, rooms: rooms.size }));
  }
  res.writeHead(404); res.end();
});

server.on('upgrade', (req, socket) => {
  const path = (req.url || '').split('?')[0];
  const key = req.headers['sec-websocket-key'];
  const origin = req.headers.origin || '';
  if (path !== '/ws' || !key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return;
  }
  if (ALLOWED.length && !ALLOWED.includes(origin)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
  }
  if (clients.size >= MAX_CLIENTS) { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }

  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = new Client(socket);
  clients.set(c.id, c);
  c.sendJSON({ type: 'welcome', id: c.id });

  socket.on('data', d => { try { c.feed(d); } catch (e) { c.close(1011); } });
  const gone = () => { if (c.closed) return; c.closed = true; leaveRoom(c, false); clients.delete(c.id); };
  socket.on('close', gone); socket.on('end', gone); socket.on('error', gone);
});

/* Ping hvert 25. sekund; fjern døde forbindelser */
setInterval(() => {
  const now = Date.now();
  for (const c of clients.values()) {
    if (now - c.lastPong > 90000) { c.socket.destroy(); continue; }
    try { c.socket.write(frame(0x9, Buffer.alloc(0))); } catch (e) { /* ignorer */ }
  }
}, 25000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log('Tactical Strike server lytter på port ' + PORT + ' (sti /ws)'));
}
module.exports = { server, rooms, clients };
