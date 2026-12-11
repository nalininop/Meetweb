(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const COLORS = ['#4f8cff', '#e5484d', '#30a46c', '#f5a524', '#a855f7', '#06b6d4', '#ec4899', '#84cc16'];
const EMOJIS = ['😀','😂','😍','😎','🤔','😢','😮','👍','👎','👏','🙏','🔥','🎉','❤️','💯','✅'];
const REACTIONS = ['👍','👏','❤️','😂','😮','🎉'];

// ---------- state ----------
let roomId = null, myId = null, hostId = null, locked = false, myName = '';
let es = null, joined = false;
let localStream = null, cameraTrack = null, screenStream = null;
let micOn = true, camOn = true, sharing = false, handUp = false;
let layout = 'grid', pinnedId = null;
let unread = 0, activeTab = 'chat';
let rtcConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }] };
const peers = new Map();   // id -> { id, name, pc, stream, polite, makingOffer, ignoreOffer, hand, audio, video, sharing }
const typingTimers = new Map();

const colorFor = (s) => COLORS[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const initial = (n) => (n || '?').trim().charAt(0).toUpperCase();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, ms = 3000) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
  $('toasts').appendChild(t); setTimeout(() => t.remove(), ms);
}
function show(screen) { for (const s of ['home', 'lobby', 'meeting']) $(s).classList.toggle('hidden', s !== screen); }

// ---------- networking ----------
async function post(body) {
  try { await fetch('/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room: roomId, id: myId, ...body }) }); }
  catch (e) { console.warn('send failed', e); }
}

// ---------- home ----------
const rand = (n) => Array.from({ length: n }, () => 'abcdefghijkmnpqrstuvwxyz'[Math.random() * 24 | 0]).join('');
const newCode = () => `${rand(3)}-${rand(4)}-${rand(3)}`;
const sanitizeCode = (s) => s.trim().toLowerCase().replace(/^.*\//, '').replace(/[^a-z0-9-]/g, '');

$('newMeeting').onclick = () => goRoom(newCode());
$('joinForm').onsubmit = (e) => { e.preventDefault(); const c = sanitizeCode($('joinCode').value); if (c.length >= 3) goRoom(c); else toast('Enter a valid meeting code'); };
function goRoom(code) { history.pushState({}, '', '/' + code); route(); }
window.onpopstate = route;

function route() {
  const code = location.pathname.replace(/^\//, '');
  if (/^[a-z0-9-]{3,64}$/i.test(code) && !joined) { roomId = code.toLowerCase(); openLobby(); }
  else if (!joined) show('home');
}

// ---------- lobby ----------
async function openLobby() {
  show('lobby');
  $('lobbyRoom').textContent = 'Meeting code: ' + roomId;
  $('nameInput').value = localStorage.getItem('meetly-name') || '';
  $('lobbyError').classList.add('hidden');
  await startPreview();
}

async function startPreview(camId, micId) {
  stopStream(localStream);
  const constraints = {
    video: camId ? { deviceId: { exact: camId } } : { width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: micId ? { deviceId: { exact: micId } } : { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  };
  try { localStream = await navigator.mediaDevices.getUserMedia(constraints); }
  catch (e1) {
    try { localStream = await navigator.mediaDevices.getUserMedia({ audio: true }); camOn = false; toast('Camera not available - joining with audio only'); }
    catch (e2) {
      try { localStream = await navigator.mediaDevices.getUserMedia({ video: true }); micOn = false; toast('Microphone not available'); }
      catch (e3) { localStream = new MediaStream(); camOn = micOn = false; showLobbyError('No camera or microphone available. You can still join and chat. (Camera access needs HTTPS or localhost.)'); }
    }
  }
  cameraTrack = localStream.getVideoTracks()[0] || null;
  $('previewVideo').srcObject = localStream;
  applyTrackStates();
  updatePreviewUI();
  fillDevices();
}
function showLobbyError(m) { const e = $('lobbyError'); e.textContent = m; e.classList.remove('hidden'); }
function stopStream(s) { if (s) s.getTracks().forEach((t) => t.stop()); }

async function fillDevices() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, cur) => {
      sel.innerHTML = '';
      devs.filter((d) => d.kind === kind).forEach((d, i) => {
        const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `${kind === 'videoinput' ? 'Camera' : 'Microphone'} ${i + 1}`;
        if (cur && d.deviceId === cur) o.selected = true; sel.appendChild(o);
      });
    };
    fill($('camSelect'), 'videoinput', cameraTrack && cameraTrack.getSettings().deviceId);
    fill($('micSelect'), 'audioinput', localStream.getAudioTracks()[0] && localStream.getAudioTracks()[0].getSettings().deviceId);
  } catch (_) {}
}
$('camSelect').onchange = () => reacquire();
$('micSelect').onchange = () => reacquire();
async function reacquire() {
  if (joined) return switchDevices();
  await startPreview($('camSelect').value, $('micSelect').value);
}
async function switchDevices() {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: $('camSelect').value } }, audio: { deviceId: { exact: $('micSelect').value } } });
    stopStream(localStream); localStream = s; cameraTrack = s.getVideoTracks()[0]; applyTrackStates();
    for (const p of peers.values()) { await setSender(p.pc, 'audio', s.getAudioTracks()[0]); if (!sharing) await setSender(p.pc, 'video', cameraTrack); }
    renderTiles(); watchLocalAudio();
  } catch (e) { toast('Could not switch device'); }
}

function applyTrackStates() {
  localStream && localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
  localStream && localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
}
function updatePreviewUI() {
  $('pvMic').classList.toggle('off', !micOn); $('pvMic').textContent = micOn ? '🎤' : '🔇';
  $('pvCam').classList.toggle('off', !camOn); $('pvCam').textContent = camOn ? '📷' : '🚫';
  const off = !camOn || !cameraTrack;
  $('previewOff').classList.toggle('hidden', !off);
  $('previewOff').textContent = initial($('nameInput').value || 'Y');
  $('previewVideo').style.visibility = off ? 'hidden' : 'visible';
}
$('pvMic').onclick = () => { micOn = !micOn; applyTrackStates(); updatePreviewUI(); };
$('pvCam').onclick = () => { camOn = !camOn; applyTrackStates(); updatePreviewUI(); };
$('nameInput').oninput = updatePreviewUI;

$('joinBtn').onclick = async () => {
  myName = $('nameInput').value.trim() || 'Guest';
  localStorage.setItem('meetly-name', myName);
  try {
    const r = await (await fetch('/api/room?room=' + roomId)).json();
    if (r.locked && r.count > 0) return showLobbyError('This meeting is locked by the host.');
    if (r.count >= 12) return showLobbyError('This meeting is full.');
  } catch (_) {}
  try { const c = await (await fetch('/api/config')).json(); if (c.iceServers) rtcConfig = { iceServers: c.iceServers }; } catch (_) {}
  enterMeeting();
};

// ---------- meeting ----------
function enterMeeting() {
  joined = true; show('meeting');
  $('roomLabel').textContent = roomId;
  buildStaticUI();
  connect();
  watchLocalAudio();
  setInterval(() => ($('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), 1000);
  updateControls();
  window.addEventListener('beforeunload', () => { if (myId) navigator.sendBeacon && navigator.sendBeacon('/send', JSON.stringify({ room: roomId, id: myId, type: 'noop' })); });
}

function connect() {
  es = new EventSource(`/events?room=${encodeURIComponent(roomId)}&name=${encodeURIComponent(myName)}`);
  es.addEventListener('welcome', (e) => {
    const d = JSON.parse(e.data);
    // reconnect case: drop old peers
    for (const p of [...peers.values()]) removePeer(p.id, true);
    myId = d.id; hostId = d.hostId; locked = d.locked;
    $('messages').innerHTML = '';
    d.chat.forEach((m) => addMessage(m, true));
    d.peers.forEach((p) => { addPeer(p, true); });
    renderAll();
    if (!camOn || !micOn) post({ type: 'state', audio: micOn, video: camOn });
    if (!d.peers.length) toast('You are the host. Share the invite link!');
  });
  es.addEventListener('peer-joined', (e) => { const p = JSON.parse(e.data); addPeer(p, false); sysMsg(`${p.name} joined`); toast(`${p.name} joined`); renderAll(); });
  es.addEventListener('peer-left', (e) => { const { id } = JSON.parse(e.data); const p = peers.get(id); if (p) { sysMsg(`${p.name} left`); toast(`${p.name} left`); } removePeer(id); renderAll(); });
  es.addEventListener('signal', (e) => onSignal(JSON.parse(e.data)));
  es.addEventListener('chat', (e) => addMessage(JSON.parse(e.data)));
  es.addEventListener('typing', (e) => onTyping(JSON.parse(e.data)));
  es.addEventListener('reaction', (e) => { const d = JSON.parse(e.data); floatReaction(d.emoji, d.id === myId ? 'You' : (peers.get(d.id) || {}).name); });
  es.addEventListener('state', (e) => {
    const d = JSON.parse(e.data); const p = peers.get(d.id); if (!p) return;
    const wasHand = p.hand; Object.assign(p, { name: d.name, hand: d.hand, audio: d.audio, video: d.video, sharing: d.sharing });
    if (d.hand && !wasHand) toast(`✋ ${p.name} raised a hand`);
    if (d.sharing && layout !== 'spotlight') setLayout('spotlight');
    if (d.sharing) pinnedId = d.id; else if (pinnedId === d.id && !d.sharing) pinnedId = null;
    renderAll();
  });
  es.addEventListener('host', (e) => { hostId = JSON.parse(e.data).hostId; toast(hostId === myId ? 'You are now the host' : 'Host changed'); renderAll(); });
  es.addEventListener('locked', (e) => { locked = JSON.parse(e.data).locked; toast(locked ? 'Meeting locked' : 'Meeting unlocked'); renderAll(); });
  es.addEventListener('force-mute', () => { if (micOn) { micOn = false; applyTrackStates(); post({ type: 'state', audio: false }); updateControls(); renderTiles(); toast('The host muted you'); } });
  es.addEventListener('kicked', () => { toast('You were removed by the host'); leave(true); });
  es.addEventListener('ended', () => { toast('The host ended the meeting'); leave(true); });
}

// ---------- WebRTC (perfect negotiation) ----------
function addPeer(info, initiator) {
  if (peers.has(info.id)) return;
  const p = { ...info, stream: new MediaStream(), polite: myId > info.id, makingOffer: false, ignoreOffer: false, pending: [] };
  p.pc = new RTCPeerConnection(rtcConfig);
  peers.set(p.id, p);
  const pc = p.pc;
  pc.ontrack = (e) => { if (!p.stream.getTracks().includes(e.track)) p.stream.addTrack(e.track); watchAudio(p.id, p.stream); renderTiles(); e.track.onunmute = renderTiles; };
  pc.onicecandidate = (e) => { if (e.candidate) post({ type: 'signal', to: p.id, data: { candidate: e.candidate } }); };
  pc.onnegotiationneeded = async () => {
    try { p.makingOffer = true; await pc.setLocalDescription(); post({ type: 'signal', to: p.id, data: { description: pc.localDescription } }); }
    catch (err) { console.error(err); } finally { p.makingOffer = false; }
  };
  pc.oniceconnectionstatechange = () => { if (pc.iceConnectionState === 'failed') pc.restartIce(); };
  if (initiator) {
    const a = pc.addTransceiver('audio', { direction: 'sendrecv' }); const v = pc.addTransceiver('video', { direction: 'sendrecv' });
    const at = localStream && localStream.getAudioTracks()[0]; const vt = currentVideoTrack();
    if (at) a.sender.replaceTrack(at); if (vt) v.sender.replaceTrack(vt);
  }
}
const currentVideoTrack = () => (sharing && screenStream ? screenStream.getVideoTracks()[0] : cameraTrack);

async function setSender(pc, kind, track) {
  const t = pc.getTransceivers().find((x) => x.receiver.track && x.receiver.track.kind === kind);
  if (t) { t.direction = 'sendrecv'; await t.sender.replaceTrack(track || null); }
}

async function onSignal({ from, data }) {
  const p = peers.get(from); if (!p) return; const pc = p.pc;
  try {
    if (data.description) {
      const d = data.description;
      const collision = d.type === 'offer' && (p.makingOffer || pc.signalingState !== 'stable');
      p.ignoreOffer = !p.polite && collision;
      if (p.ignoreOffer) return;
      await pc.setRemoteDescription(d);
      if (d.type === 'offer') {
        // attach our tracks to the transceivers created by the remote offer
        for (const t of pc.getTransceivers()) {
          const kind = t.receiver.track.kind; const track = kind === 'audio' ? (localStream && localStream.getAudioTracks()[0]) : currentVideoTrack();
          if (!t.sender.track && track) { t.direction = 'sendrecv'; await t.sender.replaceTrack(track); }
        }
        await pc.setLocalDescription(); post({ type: 'signal', to: from, data: { description: pc.localDescription } });
      }
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data.candidate); } catch (e) { if (!p.ignoreOffer) console.warn(e); }
    }
  } catch (err) { console.error('signal error', err); }
}

function removePeer(id, silent) {
  const p = peers.get(id); if (!p) return;
  try { p.pc.close(); } catch (_) {}
  const a = analysers.get(id); if (a) { analysers.delete(id); }
  peers.delete(id); if (pinnedId === id) pinnedId = null;
  const td = document.getElementById('tile-' + id); if (td) td.remove();
}

// ---------- speaking detection ----------
let audioCtx = null; const analysers = new Map();
function watchAudio(id, stream) {
  if (analysers.has(id) || !stream.getAudioTracks().length) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const src = audioCtx.createMediaStreamSource(stream); const an = audioCtx.createAnalyser(); an.fftSize = 512; src.connect(an);
    analysers.set(id, { an, buf: new Uint8Array(an.frequencyBinCount) });
  } catch (_) {}
}
function watchLocalAudio() { analysers.delete('me'); if (localStream && localStream.getAudioTracks().length) watchAudio('me', new MediaStream(localStream.getAudioTracks())); }
setInterval(() => {
  let loudest = null, max = 18;
  for (const [id, a] of analysers) {
    a.an.getByteFrequencyData(a.buf); const lvl = a.buf.reduce((s, v) => s + v, 0) / a.buf.length;
    const tile = document.getElementById('tile-' + (id === 'me' ? 'me' : id));
    const speaking = lvl > 14 && (id !== 'me' || micOn);
    if (tile) tile.classList.toggle('speaking', speaking);
    if (speaking && lvl > max && id !== 'me') { max = lvl; loudest = id; }
  }
}, 250);

// ---------- rendering ----------
function renderAll() { renderTiles(); renderPeople(); updateControls(); }

function ensureTile(id, isSelf) {
  let t = document.getElementById('tile-' + id);
  if (t) return t;
  t = document.createElement('div'); t.id = 'tile-' + id; t.className = 'tile' + (isSelf ? ' self' : '');
  t.innerHTML = `<video class="cam" autoplay playsinline ${isSelf ? 'muted' : ''}></video>
    <div class="avatar"><span></span></div>
    <button class="pin" title="Pin / unpin">📌</button>
    <div class="badges"></div>
    <div class="label"><span class="mic"></span><span class="nm"></span></div>`;
  t.querySelector('.pin').onclick = () => { pinnedId = pinnedId === id ? null : id; if (pinnedId) setLayout('spotlight'); renderTiles(); };
  t.ondblclick = () => { if (t.requestFullscreen) t.requestFullscreen(); };
  $('stage').appendChild(t); return t;
}

function renderTiles() {
  if (!joined) return;
  const list = [{ id: 'me', name: myName + ' (You)', self: true, audio: micOn, video: camOn && !!cameraTrack || sharing, hand: handUp, sharing, stream: sharing && screenStream ? screenStream : localStream }, ...[...peers.values()].map((p) => ({ ...p, self: false }))];
  const stage = $('stage');
  list.forEach((p) => {
    const t = ensureTile(p.id, p.self);
    const v = t.querySelector('video');
    if (v.srcObject !== p.stream) v.srcObject = p.stream;
    const hasVideo = p.sharing || (p.video !== false && (p.self ? true : p.stream.getVideoTracks().length > 0));
    t.classList.toggle('novideo', !hasVideo);
    t.classList.toggle('sharing', !!p.sharing);
    t.classList.toggle('hand', !!p.hand);
    t.classList.toggle('pinned', pinnedId === p.id || (pinnedId === null && layout === 'spotlight' && p.id === spotlightDefault(list)));
    v.classList.toggle('cam', !p.sharing);
    const av = t.querySelector('.avatar span'); av.textContent = initial(p.name); av.style.background = colorFor(p.name);
    t.querySelector('.nm').textContent = p.name + (p.id === hostId || (p.self && myId === hostId) ? ' ⭐' : '');
    t.querySelector('.mic').textContent = p.audio === false ? '🔇' : '';
    t.querySelector('.badges').innerHTML = (p.hand ? '<span>✋</span>' : '') + (p.sharing ? '<span>🖥️</span>' : '');
    if (!p.self) v.muted = false;
  });
  // remove stale
  [...stage.children].forEach((c) => { const id = c.id.replace('tile-', ''); if (id !== 'me' && !peers.has(id)) c.remove(); });
  // order: pinned first
  stage.style.setProperty('--n', Math.max(1, list.length - 1));
  const n = list.length; stage.style.setProperty('--cols', n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4);
  if (layout === 'grid' && n === 1) stage.style.setProperty('--cols', 1);
  stage.className = 'stage ' + layout;
  $('peopleCount').textContent = n;
}
function spotlightDefault(list) { const s = list.find((p) => p.sharing); return s ? s.id : (list.find((p) => !p.self) || list[0]).id; }

function setLayout(l) { layout = l; $('layoutBtn').textContent = l === 'grid' ? '▦ Grid' : '◧ Spotlight'; renderTiles(); }
$('layoutBtn').onclick = () => setLayout(layout === 'grid' ? 'spotlight' : 'grid');

function renderPeople() {
  const ul = $('peopleList'); ul.innerHTML = '';
  const all = [{ id: myId, name: myName + ' (You)', self: true, hand: handUp, audio: micOn }, ...peers.values()];
  const amHost = myId === hostId;
  all.forEach((p) => {
    const li = document.createElement('li');
    li.innerHTML = `<div class="av" style="background:${colorFor(p.name)}">${esc(initial(p.name))}</div><div class="nm">${esc(p.name)}${p.id === hostId ? ' ⭐' : ''}</div><div class="acts"></div>`;
    const acts = li.querySelector('.acts');
    if (p.hand) acts.insertAdjacentHTML('beforeend', '<span title="Hand raised">✋</span>');
    acts.insertAdjacentHTML('beforeend', `<span>${p.audio === false ? '🔇' : '🎤'}</span>`);
    if (amHost && !p.self) {
      const mk = (txt, title, fn) => { const b = document.createElement('button'); b.textContent = txt; b.title = title; b.onclick = fn; acts.appendChild(b); };
      mk('🔇', 'Mute', () => post({ type: 'mute', target: p.id }));
      mk('⭐', 'Make host', () => confirm(`Make ${p.name} the host?`) && post({ type: 'make-host', target: p.id }));
      mk('🚫', 'Remove', () => confirm(`Remove ${p.name}?`) && post({ type: 'kick', target: p.id }));
    }
    ul.appendChild(li);
  });
  $('hostTools').classList.toggle('hidden', !amHost);
  $('lockBtn').textContent = locked ? '🔓 Unlock meeting' : '🔒 Lock meeting';
  $('lockIcon').classList.toggle('hidden', !locked);
  // private chat targets
  const sel = $('chatTo'); const cur = sel.value; sel.innerHTML = '<option value="">Everyone</option>';
  peers.forEach((p) => { const o = document.createElement('option'); o.value = p.id; o.textContent = 'Private: ' + p.name; sel.appendChild(o); });
  sel.value = peers.has(cur) ? cur : '';
}

// ---------- controls ----------
function updateControls() {
  const set = (id, cls, ic, lb) => { const b = $(id); b.classList.remove('off', 'on'); if (cls) b.classList.add(cls); if (ic) b.querySelector('.ic').textContent = ic; if (lb) b.querySelector('.lb').textContent = lb; };
  set('micBtn', micOn ? '' : 'off', micOn ? '🎤' : '🔇', micOn ? 'Mute' : 'Unmute');
  set('camBtn', camOn ? '' : 'off', camOn ? '📷' : '🚫', camOn ? 'Stop video' : 'Start video');
  set('shareBtn', sharing ? 'on' : '', null, sharing ? 'Stop share' : 'Share');
  set('handBtn', handUp ? 'on' : '');
  set('recBtn', recorder ? 'on' : '', null, recorder ? 'Stop' : 'Record');
  set('chatBtn', !$('side').classList.contains('hidden') ? 'on' : '');
}

function buildStaticUI() {
  if (buildStaticUI.done) return; buildStaticUI.done = true;
  $('emojiPicker').innerHTML = EMOJIS.map((e) => `<button type="button">${e}</button>`).join('');
  $('emojiPicker').onclick = (e) => { if (e.target.tagName === 'BUTTON') { $('chatInput').value += e.target.textContent; $('chatInput').focus(); } };
  $('emojiBtn').onclick = () => $('emojiPicker').classList.toggle('hidden');
  $('reactMenu').innerHTML = REACTIONS.map((e) => `<button type="button">${e}</button>`).join('');
  $('reactMenu').onclick = (e) => { if (e.target.tagName === 'BUTTON') { post({ type: 'reaction', emoji: e.target.textContent }); $('reactMenu').classList.add('hidden'); } };
  $('reactBtn').onclick = () => $('reactMenu').classList.toggle('hidden');
}

const toggleMic = () => { micOn = !micOn; applyTrackStates(); post({ type: 'state', audio: micOn }); updateControls(); renderTiles(); renderPeople(); };
const toggleCam = () => { if (!cameraTrack) return toast('No camera available'); camOn = !camOn; applyTrackStates(); post({ type: 'state', video: camOn }); updateControls(); renderTiles(); };
const toggleHand = () => { handUp = !handUp; post({ type: 'state', hand: handUp }); updateControls(); renderTiles(); renderPeople(); };
$('micBtn').onclick = toggleMic; $('camBtn').onclick = toggleCam; $('handBtn').onclick = toggleHand;

async function toggleShare() {
  if (sharing) return stopShare();
  if (!navigator.mediaDevices.getDisplayMedia) return toast('Screen sharing is not supported on this device');
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
  } catch (e) { return; }
  sharing = true;
  const track = screenStream.getVideoTracks()[0];
  track.onended = stopShare;
  for (const p of peers.values()) await setSender(p.pc, 'video', track);
  post({ type: 'state', sharing: true });
  setLayout('spotlight'); pinnedId = 'me'; renderAll();
}
async function stopShare() {
  if (!sharing) return;
  sharing = false; stopStream(screenStream); screenStream = null;
  for (const p of peers.values()) await setSender(p.pc, 'video', cameraTrack);
  post({ type: 'state', sharing: false }); if (pinnedId === 'me') pinnedId = null; renderAll();
}
$('shareBtn').onclick = toggleShare;

// recording: captures this tab (video + remote audio) and mixes in your mic
let recorder = null, recChunks = [], recTimer = null, recStart = 0, recCtx = null, recDisplay = null;
async function toggleRecord() {
  if (recorder) { recorder.stop(); return; }
  if (!navigator.mediaDevices.getDisplayMedia) return toast('Recording is not supported on this device');
  try {
    recDisplay = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, preferCurrentTab: true });
  } catch (_) { return; }
  const tracks = [...recDisplay.getVideoTracks()];
  recCtx = new AudioContext(); const dest = recCtx.createMediaStreamDestination();
  if (recDisplay.getAudioTracks().length) recCtx.createMediaStreamSource(new MediaStream(recDisplay.getAudioTracks())).connect(dest);
  else peers.forEach((p) => p.stream.getAudioTracks().length && recCtx.createMediaStreamSource(new MediaStream(p.stream.getAudioTracks())).connect(dest));
  if (localStream && localStream.getAudioTracks()[0]) recCtx.createMediaStreamSource(new MediaStream([localStream.getAudioTracks()[0]])).connect(dest);
  tracks.push(...dest.stream.getAudioTracks());
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  recorder = new MediaRecorder(new MediaStream(tracks), mime ? { mimeType: mime } : undefined);
  recChunks = [];
  recorder.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
  recorder.onstop = () => {
    const blob = new Blob(recChunks, { type: 'video/webm' }); const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `meetly-${roomId}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.webm`; a.click();
    stopStream(recDisplay); recCtx.close(); clearInterval(recTimer); recorder = null; $('recBadge').classList.add('hidden'); updateControls(); toast('Recording saved to your downloads');
  };
  recDisplay.getVideoTracks()[0].onended = () => recorder && recorder.stop();
  recorder.start(1000); recStart = Date.now(); $('recBadge').classList.remove('hidden');
  recTimer = setInterval(() => { const s = (Date.now() - recStart) / 1000 | 0; $('recTime').textContent = String(s / 60 | 0).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }, 500);
  updateControls(); toast('Recording started (only on your device)');
}
$('recBtn').onclick = toggleRecord;
// blur is not supported without an ML model, so hide that control
if ($('blurBtn')) $('blurBtn').remove();

$('inviteBtn').onclick = async () => {
  const url = location.origin + '/' + roomId;
  try { await navigator.clipboard.writeText(url); toast('Invite link copied'); } catch (_) { prompt('Copy this link:', url); }
};
$('leaveBtn').onclick = () => leave(false);
function leave(forced) {
  if (es) es.close();
  for (const p of [...peers.values()]) removePeer(p.id, true);
  stopStream(localStream); stopStream(screenStream);
  if (recorder) recorder.stop();
  setTimeout(() => (location.href = '/'), forced ? 1500 : 0);
}
$('muteAllBtn').onclick = () => { post({ type: 'mute-all' }); toast('Muted everyone'); };
$('lockBtn').onclick = () => post({ type: 'lock', value: !locked });
$('endAllBtn').onclick = () => { if (confirm('End the meeting for everyone?')) { post({ type: 'end-all' }); leave(false); } };

// ---------- side panel & chat ----------
function openSide(tab) {
  $('side').classList.remove('hidden'); setTab(tab || activeTab); updateControls();
}
function setTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('chatPane').classList.toggle('hidden', tab !== 'chat'); $('peoplePane').classList.toggle('hidden', tab !== 'people');
  if (tab === 'chat') { unread = 0; $('chatBadge').classList.add('hidden'); const m = $('messages'); m.scrollTop = m.scrollHeight; }
}
document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
$('chatBtn').onclick = () => { $('side').classList.contains('hidden') ? openSide('chat') : ($('side').classList.add('hidden'), updateControls()); };
$('closeSide').onclick = () => { $('side').classList.add('hidden'); updateControls(); };

function linkify(parent, text) {
  const re = /(https?:\/\/[^\s<]+)/g; let last = 0, m;
  while ((m = re.exec(text))) {
    parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a'); a.href = m[0]; a.textContent = m[0]; a.target = '_blank'; a.rel = 'noopener noreferrer'; parent.appendChild(a);
    last = m.index + m[0].length;
  }
  parent.appendChild(document.createTextNode(text.slice(last)));
}

function addMessage(m, silent) {
  const mine = m.from === myId; const box = $('messages');
  const div = document.createElement('div'); div.className = 'msg' + (mine ? ' me' : '') + (m.to ? ' private' : '');
  const meta = document.createElement('div'); meta.className = 'meta';
  const time = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const toName = m.to ? (m.to === myId ? 'you' : (peers.get(m.to) || {}).name || 'someone') : '';
  meta.textContent = `${mine ? 'You' : m.name}${m.to ? ' → ' + toName + ' (private)' : ''} · ${time}`;
  const bubble = document.createElement('div'); bubble.className = 'bubble';
  if (m.text) linkify(bubble, m.text);
  if (m.file) {
    const isImg = /^image\/(png|jpe?g|gif|webp)$/.test(m.file.type);
    const dataUrl = m.file.data.startsWith('data:') ? m.file.data : '';
    if (isImg && dataUrl.startsWith('data:image/')) { const img = document.createElement('img'); img.src = dataUrl; bubble.appendChild(img); }
    const a = document.createElement('a'); a.textContent = '📎 ' + m.file.name; a.download = m.file.name; a.href = dataUrl; a.style.display = 'block'; a.style.marginTop = '4px'; bubble.appendChild(a);
  }
  div.append(meta, bubble); box.appendChild(div); box.scrollTop = box.scrollHeight;
  if (!silent && !mine && ($('side').classList.contains('hidden') || activeTab !== 'chat')) {
    unread++; const b = $('chatBadge'); b.textContent = unread; b.classList.remove('hidden'); toast(`💬 ${m.name}: ${(m.text || m.file.name).slice(0, 60)}`);
  }
}
function sysMsg(t) { const d = document.createElement('div'); d.className = 'msg sys'; d.textContent = t; $('messages').appendChild(d); }

function sendChat() {
  const text = $('chatInput').value.trim(); if (!text) return;
  post({ type: 'chat', text, to: $('chatTo').value || null }); $('chatInput').value = '';
}
$('sendBtn').onclick = sendChat;
let lastTyping = 0;
$('chatInput').onkeydown = (e) => { if (e.key === 'Enter') sendChat(); else if (Date.now() - lastTyping > 2000) { lastTyping = Date.now(); post({ type: 'typing' }); } };
$('fileInput').onchange = (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (f.size > 1.8 * 1024 * 1024) return toast('File too large (max ~1.8 MB)');
  const r = new FileReader(); r.onload = () => post({ type: 'chat', text: '', file: { name: f.name, type: f.type, data: r.result }, to: $('chatTo').value || null }); r.readAsDataURL(f);
};
function onTyping({ id, name }) {
  typingTimers.set(id, { name, t: Date.now() });
  const render = () => { const now = Date.now(); const names = [...typingTimers.values()].filter((x) => now - x.t < 3000).map((x) => x.name); $('typing').textContent = names.length ? names.join(', ') + (names.length > 1 ? ' are typing…' : ' is typing…') : ''; };
  render(); setTimeout(render, 3100);
}

function floatReaction(emoji, name) {
  const el = document.createElement('div'); el.className = 'float'; el.style.left = 10 + Math.random() * 70 + '%';
  el.innerHTML = `${esc(emoji)}<small>${esc(name || '')}</small>`; $('reactionLayer').appendChild(el); setTimeout(() => el.remove(), 2700);
}

// ---------- shortcuts ----------
document.addEventListener('keydown', (e) => {
  if (!joined || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) || e.ctrlKey || e.metaKey) return;
  const k = e.key.toLowerCase();
  if (k === 'm') toggleMic(); else if (k === 'v') toggleCam(); else if (k === 's') toggleShare(); else if (k === 'h') toggleHand(); else if (k === 'c') $('chatBtn').click();
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.ctl-wrap')) $('reactMenu').classList.add('hidden');
  if (!e.target.closest('.composer')) $('emojiPicker').classList.add('hidden');
});

route();
})();
