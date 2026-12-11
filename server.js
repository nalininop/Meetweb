// Meetly - zero-dependency signaling + chat server (Node 16+)
// Realtime push: Server-Sent Events. Client -> server: HTTP POST.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MAX_PEERS = 12;          // mesh WebRTC works best up to ~8-12
const MAX_BODY = 3 * 1024 * 1024;
const MAX_CHAT_HISTORY = 200;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

/** rooms: id -> { peers: Map<peerId, Peer>, chat: [], hostId, locked } */
const rooms = new Map();

const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').slice(0, n);
const send = (peer, event, data) => {
  try { peer.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
};
const publicPeer = (p) => ({ id: p.id, name: p.name, hand: p.hand, audio: p.audio, video: p.video, sharing: p.sharing });
const broadcast = (room, event, data, exceptId) => {
  for (const p of room.peers.values()) if (p.id !== exceptId) send(p, event, data);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function leave(room, peerId) {
  const peer = room.peers.get(peerId);
  if (!peer) return;
  room.peers.delete(peerId);
  clearInterval(peer.ping);
  broadcast(room, 'peer-left', { id: peerId });
  if (room.peers.size === 0) { rooms.delete(room.id); return; }
  if (room.hostId === peerId) {
    room.hostId = room.peers.keys().next().value;
    broadcast(room, 'host', { hostId: room.hostId });
  }
}

function handleEvents(req, res, url) {
  const roomId = clean(url.searchParams.get('room'), 64).toLowerCase();
  const name = clean(url.searchParams.get('name'), 40) || 'Guest';
  if (!/^[a-z0-9-]{3,64}$/.test(roomId)) { res.writeHead(400); return res.end('bad room'); }

  let room = rooms.get(roomId);
  if (!room) { room = { id: roomId, peers: new Map(), chat: [], hostId: null, locked: false }; rooms.set(roomId, room); }
  if (room.locked && room.peers.size > 0) { res.writeHead(403); return res.end('locked'); }
  if (room.peers.size >= MAX_PEERS) { res.writeHead(429); return res.end('full'); }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');

  const id = crypto.randomBytes(6).toString('hex');
  const peer = { id, name, res, hand: false, audio: true, video: true, sharing: false, last: Date.now() };
  if (!room.hostId) room.hostId = id;
  const existing = [...room.peers.values()].map(publicPeer);
  room.peers.set(id, peer);

  send(peer, 'welcome', { id, hostId: room.hostId, locked: room.locked, peers: existing, chat: room.chat });
  broadcast(room, 'peer-joined', publicPeer(peer), id);
  peer.ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 15000);
  req.on('close', () => leave(room, id));
}

async function handleSend(req, res) {
  let b;
  try { b = await readBody(req); } catch (_) { res.writeHead(400); return res.end('bad'); }
  const room = rooms.get(clean(b.room, 64));
  const me = room && room.peers.get(b.id);
  if (!me) { res.writeHead(404); return res.end('no room'); }
  const ok = () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); };
  const isHost = room.hostId === me.id;

  switch (b.type) {
    case 'signal': {           // WebRTC offer/answer/ICE relay
      const to = room.peers.get(b.to);
      if (to) send(to, 'signal', { from: me.id, data: b.data });
      break;
    }
    case 'chat': {
      const msg = { id: crypto.randomBytes(4).toString('hex'), from: me.id, name: me.name, ts: Date.now(),
        text: clean(b.text, 2000), to: b.to && room.peers.has(b.to) ? b.to : null };
      if (b.file && b.file.data && String(b.file.data).length < 2.5 * 1024 * 1024) {
        msg.file = { name: clean(b.file.name, 120), type: clean(b.file.type, 80), data: String(b.file.data) };
      }
      if (!msg.text && !msg.file) break;
      if (msg.to) { send(me, 'chat', msg); const t = room.peers.get(msg.to); if (t) send(t, 'chat', msg); }
      else { room.chat.push(msg); if (room.chat.length > MAX_CHAT_HISTORY) room.chat.shift(); broadcast(room, 'chat', msg); }
      break;
    }
    case 'typing': broadcast(room, 'typing', { id: me.id, name: me.name }, me.id); break;
    case 'reaction': broadcast(room, 'reaction', { id: me.id, emoji: clean(b.emoji, 8) }); break;
    case 'state': {
      for (const k of ['hand', 'audio', 'video', 'sharing']) if (typeof b[k] === 'boolean') me[k] = b[k];
      broadcast(room, 'state', publicPeer(me), me.id);
      break;
    }
    case 'rename': me.name = clean(b.name, 40) || me.name; broadcast(room, 'state', publicPeer(me), me.id); break;
    // ---- host controls ----
    case 'mute-all': if (isHost) broadcast(room, 'force-mute', {}, me.id); break;
    case 'mute': if (isHost) { const t = room.peers.get(b.target); if (t) send(t, 'force-mute', {}); } break;
    case 'kick': if (isHost) { const t = room.peers.get(b.target); if (t && t.id !== me.id) { send(t, 'kicked', {}); setTimeout(() => { try { t.res.end(); } catch (_) {} }, 200); } } break;
    case 'lock': if (isHost) { room.locked = !!b.value; broadcast(room, 'locked', { locked: room.locked }); } break;
    case 'make-host': if (isHost && room.peers.has(b.target)) { room.hostId = b.target; broadcast(room, 'host', { hostId: room.hostId }); } break;
    case 'end-all': if (isHost) broadcast(room, 'ended', {}, me.id); break;
  }
  ok();
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' ) p = '/index.html';
  else if (/^\/[a-z0-9-]{3,64}$/i.test(p) && !fs.existsSync(path.join(PUBLIC, p))) p = '/index.html'; // /room-name
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/events') return handleEvents(req, res, url);
  if (req.method === 'POST' && url.pathname === '/send') return handleSend(req, res);
  if (req.method === 'GET' && url.pathname === '/api/config') {
    // Optional TURN relay for strict networks: TURN_URL=turn:host:3478 TURN_USER=.. TURN_PASS=..
    const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    if (process.env.TURN_URL) iceServers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ iceServers }));
  }
  if (req.method === 'GET' && url.pathname === '/api/room') {
    const r = rooms.get(clean(url.searchParams.get('room'), 64).toLowerCase());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ count: r ? r.peers.size : 0, locked: !!(r && r.locked) }));
  }
  if (req.method === 'GET') return serveStatic(req, res, url);
  res.writeHead(405); res.end();
}).listen(PORT, () => console.log(`Meetly running -> http://localhost:${PORT}`));
