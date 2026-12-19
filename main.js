const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  screen,
  Tray,
  Menu,
  nativeImage,
  desktopCapturer,
  session,
  Notification,
  shell
} = require('electron');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');

const UDP_PORT = 41234;
const CHAT_PORT = 41235;
const FILE_PORT = 41236;
const SCREEN_PORT = 41237;
const PEER_TIMEOUT_MS = 25000;

let mainWindow = null;
let tray = null;
let isQuitting = false;
let isCompact = false;
let isPinned = false;
let prevBounds = null;
let pendingScreenSourceId = null;

// Remote Mouse & Keyboard Control state (OFF by default)
let remoteControlEnabled = false;
let inputHelper = null;

// Direct TCP Screen Share state
let screenServer = null;
let activeHostSession = null; // { token, targetIp, sockets: Set<net.Socket> }
let viewerScreenSocket = null;

let myId = '';
let myName = os.hostname();
const peers = new Map();
const outgoingFiles = new Map();
const acceptedIncoming = new Map();
const incomingOffers = new Map();
const activeSockets = new Map();

let udpSocket = null;
let chatServer = null;
let fileServer = null;
let helloInterval = null;
let cleanupInterval = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

// ---------- BINARY TCP FRAMING (Type 1 = JPEG frame, Type 2 = JSON control) ----------
function packFrame(type, payloadBuf) {
  const buf = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(buf.length, 1);
  return Buffer.concat([header, buf]);
}

function packJsonFrame(obj) {
  return packFrame(2, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function createFrameParser(onPacket) {
  let acc = Buffer.alloc(0);
  return (chunk) => {
    acc = acc.length ? Buffer.concat([acc, chunk]) : chunk;
    while (acc.length >= 5) {
      const type = acc.readUInt8(0);
      const len = acc.readUInt32BE(1);
      if (len > 15 * 1024 * 1024) {
        acc = Buffer.alloc(0);
        return false;
      }
      if (acc.length < 5 + len) break;
      const payload = Buffer.from(acc.subarray(5, 5 + len));
      acc = acc.subarray(5 + len);
      onPacket(type, payload);
    }
    return true;
  };
}

// ---------- WINDOWS REMOTE MOUSE & KEYBOARD HELPER ----------
function startInputHelper() {
  if (inputHelper || process.platform !== 'win32') return;
  const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class NexusInput {
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint f, UIntPtr e);
}
"@
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $p = $line.Split(' ')
  switch ($p[0]) {
    'M'  { [NexusInput]::mouse_event(0x8001, [int]$p[1], [int]$p[2], 0, [UIntPtr]::Zero) }
    'LD' { [NexusInput]::mouse_event(0x8003, [int]$p[1], [int]$p[2], 0, [UIntPtr]::Zero) }
    'LU' { [NexusInput]::mouse_event(0x8005, [int]$p[1], [int]$p[2], 0, [UIntPtr]::Zero) }
    'RD' { [NexusInput]::mouse_event(0x8009, [int]$p[1], [int]$p[2], 0, [UIntPtr]::Zero) }
    'RU' { [NexusInput]::mouse_event(0x8011, [int]$p[1], [int]$p[2], 0, [UIntPtr]::Zero) }
    'MD' { [NexusInput]::mouse_event(0x8021, [int]$p[1], [int]$p[2], 0, [UIntPtr]::Zero) }
    'MU' { [NexusInput]::mouse_event(0x8041, [int]$p[1], [int]$p[2], 0, [UIntPtr]::Zero) }
    'W'  { [NexusInput]::mouse_event(0x0800, 0, 0, [int]$p[1], [UIntPtr]::Zero) }
    'KD' { [NexusInput]::keybd_event([byte]$p[1], 0, 0, [UIntPtr]::Zero) }
    'KU' { [NexusInput]::keybd_event([byte]$p[1], 0, 2, [UIntPtr]::Zero) }
  }
}
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  inputHelper = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] }
  );
  inputHelper.on('exit', () => { inputHelper = null; });
  inputHelper.on('error', () => { inputHelper = null; });
}

function stopInputHelper() {
  remoteControlEnabled = false;
  if (inputHelper) {
    try { inputHelper.stdin.end(); } catch {}
    try { inputHelper.kill(); } catch {}
    inputHelper = null;
  }
}

function dispatchRemoteInput(cmd) {
  if (!remoteControlEnabled || !inputHelper || !inputHelper.stdin || inputHelper.stdin.destroyed) return;
  if (!cmd || typeof cmd !== 'object') return;
  const clampCoord = (v) => Math.max(0, Math.min(65535, Math.round(Number(v) * 65535)));
  let line = '';

  if (cmd.t === 'move') {
    line = `M ${clampCoord(cmd.x)} ${clampCoord(cmd.y)}`;
  } else if (cmd.t === 'down' || cmd.t === 'up') {
    const x = clampCoord(cmd.x);
    const y = clampCoord(cmd.y);
    const isDown = cmd.t === 'down';
    if (cmd.b === 0) line = `${isDown ? 'LD' : 'LU'} ${x} ${y}`;
    else if (cmd.b === 2) line = `${isDown ? 'RD' : 'RU'} ${x} ${y}`;
    else if (cmd.b === 1) line = `${isDown ? 'MD' : 'MU'} ${x} ${y}`;
  } else if (cmd.t === 'wheel') {
    const delta = Math.max(-600, Math.min(600, Math.round(Number(cmd.d) || 0)));
    line = `W ${delta}`;
  } else if (cmd.t === 'kd' || cmd.t === 'ku') {
    const vk = Math.round(Number(cmd.vk));
    if (vk >= 1 && vk <= 254) {
      line = `${cmd.t === 'kd' ? 'KD' : 'KU'} ${vk}`;
    }
  }

  if (line) {
    try { inputHelper.stdin.write(line + '\n'); } catch {}
  }
}

// ---------- CONFIG & NETWORK HELPERS ----------
function getConfigPath() {
  return path.join(app.getPath('userData'), 'nexuslan-config.json');
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const data = JSON.parse(raw);
    if (data.id) myId = String(data.id);
    if (data.name && typeof data.name === 'string' && data.name.trim()) {
      myName = data.name.trim().slice(0, 40);
    }
  } catch {
    myId = crypto.randomUUID();
    saveConfig();
  }
  if (!myId) {
    myId = crypto.randomUUID();
    saveConfig();
  }
}

function saveConfig() {
  try {
    fs.writeFileSync(getConfigPath(), JSON.stringify({ id: myId, name: myName }, null, 2));
  } catch {}
}

function normalizeIp(addr) {
  if (!addr) return '';
  return String(addr).replace(/^::ffff:/, '');
}

function computeBroadcast(addr, mask) {
  const a = addr.split('.').map(Number);
  const m = mask.split('.').map(Number);
  if (a.length !== 4 || m.length !== 4 || a.some(Number.isNaN) || m.some(Number.isNaN)) {
    return '255.255.255.255';
  }
  return a.map((octet, i) => octet | (~m[i] & 255)).join('.');
}

function getLocalInterfaces() {
  const nets = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.')) {
        list.push({
          name,
          address: ni.address,
          netmask: ni.netmask || '255.255.255.0',
          broadcast: computeBroadcast(ni.address, ni.netmask || '255.255.255.0')
        });
      }
    }
  }
  list.sort((a, b) => {
    const score = (i) => (/wi-fi|ethernet|wlan|eth/i.test(i.name) ? 0 : 1);
    return score(a) - score(b);
  });
  return list;
}

function getPrimaryIp() {
  const list = getLocalInterfaces();
  return list.length ? list[0].address : '127.0.0.1';
}

function getSelfInfo() {
  return {
    id: myId,
    name: myName,
    hostname: os.hostname(),
    ip: getPrimaryIp(),
    interfaces: getLocalInterfaces().map((i) => i.address),
    chatPort: CHAT_PORT,
    filePort: FILE_PORT,
    screenPort: SCREEN_PORT
  };
}

function sendToUI(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function emitPeers() {
  const list = Array.from(peers.values()).sort((a, b) => a.name.localeCompare(b.name));
  sendToUI('peers:update', list);
}

function emitWindowState() {
  sendToUI('win:state', {
    compact: isCompact,
    pinned: isPinned,
    maximized: mainWindow && !mainWindow.isDestroyed() ? mainWindow.isMaximized() : false
  });
}

// ---------- BUILT-IN TRAY & WINDOW ICON ----------
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createTrayIcon() {
  const size = 16;
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const p = rowStart + 1 + x * 4;
      const inCorner = (x === 0 || x === size - 1) && (y === 0 || y === size - 1);
      if (inCorner) {
        raw[p] = 0; raw[p + 1] = 0; raw[p + 2] = 0; raw[p + 3] = 0;
      } else {
        const isGlyph =
          ((x === 4 || x === 11) && y >= 3 && y <= 12) ||
          (y >= 4 && y <= 11 && Math.abs(x - (4 + ((y - 4) * 7) / 7)) < 1.15);
        if (isGlyph) {
          raw[p] = 255; raw[p + 1] = 255; raw[p + 2] = 255; raw[p + 3] = 255;
        } else {
          const t = (x + y) / (size * 2);
          raw[p] = Math.round(37 + (6 - 37) * t);
          raw[p + 1] = Math.round(99 + (182 - 99) * t);
          raw[p + 2] = Math.round(235 + (212 - 235) * t);
          raw[p + 3] = 255;
        }
      }
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw);
  const png = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
  return nativeImage.createFromBuffer(png);
}

// ---------- WINDOW & TRAY ----------
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleCompactMode(targetWin) {
  const win = targetWin || mainWindow;
  if (!win || win.isDestroyed()) return { compact: isCompact, pinned: isPinned };
  if (win.isMaximized()) win.unmaximize();

  if (!isCompact) {
    prevBounds = win.getBounds();
    const wa = screen.getPrimaryDisplay().workArea;
    const width = 360;
    const height = Math.min(540, wa.height - 24);
    isCompact = true;
    isPinned = true;
    win.setAlwaysOnTop(true, 'floating');
    win.setBounds({
      x: Math.round(wa.x + wa.width - width - 16),
      y: Math.round(wa.y + wa.height - height - 16),
      width,
      height
    });
  } else {
    isCompact = false;
    isPinned = false;
    win.setAlwaysOnTop(false);
    if (prevBounds && prevBounds.width >= 400 && prevBounds.height >= 400) {
      win.setBounds(prevBounds);
    } else {
      win.setSize(1120, 720);
      win.center();
    }
  }
  emitWindowState();
  return { compact: isCompact, pinned: isPinned };
}

function createWindow() {
  const icon = createTrayIcon();
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 340,
    minHeight: 460,
    frame: false,
    resizable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    show: false,
    backgroundColor: '#0b0f19',
    title: 'NexusLAN',
    icon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    emitWindowState();
  });

  mainWindow.on('maximize', emitWindowState);
  mainWindow.on('unmaximize', emitWindowState);
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (!isQuitting) {
      isQuitting = true;
      app.quit();
    }
  });

  tray = new Tray(icon);
  tray.setToolTip(`NexusLAN — ${myName} (${getPrimaryIp()})`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open NexusLAN', click: showMainWindow },
      { label: 'Toggle Compact View', click: () => { showMainWindow(); toggleCompactMode(); } },
      { type: 'separator' },
      { label: 'Quit NexusLAN', click: () => { isQuitting = true; app.quit(); } }
    ])
  );
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);

  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const chosen = pendingScreenSourceId
        ? sources.find((s) => s.id === pendingScreenSourceId)
        : sources.find((s) => s.id.startsWith('screen:')) || sources[0];
      if (!chosen) return callback(null);
      callback({ video: chosen });
    } catch {
      callback(null);
    }
  });
}

// ---------- LAN UDP DISCOVERY + TCP KEEPALIVE ----------
function broadcastHello(targetIp) {
  if (!udpSocket) return;
  const pkt = Buffer.from(
    JSON.stringify({
      type: 'nexuslan-hello',
      id: myId,
      name: myName,
      ip: getPrimaryIp(),
      port: CHAT_PORT,
      filePort: FILE_PORT
    })
  );
  if (targetIp) {
    udpSocket.send(pkt, UDP_PORT, targetIp, () => {});
    return;
  }
  const targets = new Set(['255.255.255.255']);
  for (const ni of getLocalInterfaces()) targets.add(ni.broadcast);
  for (const t of targets) udpSocket.send(pkt, UDP_PORT, t, () => {});
}

function broadcastBye() {
  if (!udpSocket) return;
  const pkt = Buffer.from(JSON.stringify({ type: 'nexuslan-bye', id: myId }));
  try { udpSocket.send(pkt, UDP_PORT, '255.255.255.255', () => {}); } catch {}
}

function upsertPeer(ip, data, manual = false, pingMs = null) {
  const cleanIp = normalizeIp(ip);
  const localIps = new Set(getLocalInterfaces().map((i) => i.address));
  localIps.add('127.0.0.1');
  if (!cleanIp || localIps.has(cleanIp)) return;
  if (data.id && data.id === myId) return;

  const existing = peers.get(cleanIp);
  peers.set(cleanIp, {
    id: data.id || (existing && existing.id) || cleanIp,
    name: String(data.name || (existing && existing.name) || cleanIp).slice(0, 40),
    ip: cleanIp,
    port: data.port || CHAT_PORT,
    filePort: data.filePort || FILE_PORT,
    pingMs: pingMs !== null ? pingMs : existing ? existing.pingMs : null,
    manual: manual || (existing ? existing.manual : false),
    online: true,
    lastSeen: Date.now()
  });
  emitPeers();
}

function startUdpDiscovery() {
  try {
    udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udpSocket.on('error', () => {});
    udpSocket.on('message', (msg, rinfo) => {
      let data;
      try { data = JSON.parse(msg.toString('utf8')); } catch { return; }
      if (!data || !data.type || data.id === myId) return;
      const ip = normalizeIp(rinfo.address);
      if (data.type === 'nexuslan-hello') {
        upsertPeer(ip, data);
      } else if (data.type === 'nexuslan-bye') {
        if (peers.has(ip)) { peers.delete(ip); emitPeers(); }
      }
    });
    udpSocket.bind(UDP_PORT, () => {
      try { udpSocket.setBroadcast(true); } catch {}
      broadcastHello();
    });

    helloInterval = setInterval(() => broadcastHello(), 3000);

    // TCP keepalive + cleanup so peers stay online even when UDP broadcast is filtered
    cleanupInterval = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [ip, peer] of peers.entries()) {
        if (now - peer.lastSeen > 8000) {
          pingPeer(ip, peer.port).then((res) => {
            if (res.ok) upsertPeer(ip, res.reply, peer.manual, res.pingMs);
          });
        }
        if (now - peer.lastSeen > PEER_TIMEOUT_MS) {
          if (peer.manual) {
            if (peer.online) { peer.online = false; changed = true; }
          } else {
            peers.delete(ip); changed = true;
          }
        }
      }
      if (changed) emitPeers();
    }, 6000);
  } catch {}
}

// ---------- TCP MESSAGING & SIGNALING ----------
function sendTcpJson(ip, port, obj) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: ip, port: port || CHAT_PORT });
    let done = false;
    socket.setTimeout(5000);
    const finish = (err) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(true);
    };
    socket.on('connect', () => socket.end(JSON.stringify(obj) + '\n', () => finish(null)));
    socket.on('timeout', () => finish(new Error('Connection timed out')));
    socket.on('error', (err) => finish(err));
  });
}

function pingPeer(ip, port = CHAT_PORT) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host: ip, port });
    let buf = '';
    let done = false;
    socket.setTimeout(3500);
    const finish = (res) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(res);
    };
    socket.on('connect', () => socket.write(JSON.stringify({ type: 'ping', id: myId, name: myName }) + '\n'));
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        try {
          const reply = JSON.parse(buf.slice(0, nl));
          if (reply.type === 'pong') return finish({ ok: true, pingMs: Math.max(1, Date.now() - started), reply });
        } catch {}
        finish({ ok: false, error: 'Invalid response' });
      }
    });
    socket.on('timeout', () => finish({ ok: false, error: 'Host unreachable or firewall blocked' }));
    socket.on('error', (err) => finish({ ok: false, error: err.message }));
  });
}

function notifyUser(title, body) {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFocused()) return;
  if (Notification.isSupported()) {
    const n = new Notification({ title, body });
    n.on('click', showMainWindow);
    n.show();
  }
}

function handleIncomingChat(msg, fromIp, socket) {
  if (!msg || !msg.type) return;
  if (msg.type === 'ping') {
    if (msg.id !== myId) upsertPeer(fromIp, { id: msg.id, name: msg.name, port: CHAT_PORT, filePort: FILE_PORT });
    socket.write(JSON.stringify({ type: 'pong', id: myId, name: myName, port: CHAT_PORT, filePort: FILE_PORT }) + '\n');
    return;
  }
  if (msg.fromId === myId) return;
  if (msg.fromId) upsertPeer(fromIp, { id: msg.fromId, name: msg.fromName, port: CHAT_PORT, filePort: FILE_PORT });

  if (msg.type === 'chat' || msg.type === 'broadcast') {
    const incoming = {
      id: msg.id || crypto.randomUUID(),
      type: msg.type,
      fromIp,
      fromId: msg.fromId,
      fromName: msg.fromName || fromIp,
      text: String(msg.text || ''),
      ts: msg.ts || Date.now(),
      direction: 'in'
    };
    sendToUI('chat:message', incoming);
    notifyUser(msg.type === 'broadcast' ? `Broadcast from ${incoming.fromName}` : incoming.fromName, incoming.text.slice(0, 120));
  } else if (msg.type === 'file-offer') {
    const offer = {
      transferId: msg.transferId,
      token: msg.token,
      fileName: path.basename(String(msg.fileName || 'file')),
      size: Number(msg.size || 0),
      fromIp,
      fromName: msg.fromName || fromIp,
      ts: msg.ts || Date.now()
    };
    incomingOffers.set(offer.transferId, offer);
    sendToUI('file:offer', offer);
    notifyUser(`File from ${offer.fromName}`, offer.fileName);
  } else if (msg.type === 'file-accept') {
    const out = outgoingFiles.get(msg.transferId);
    if (out && out.token === msg.token && !out.canceled) {
      streamFileToPeer(msg.transferId, out, fromIp, msg.filePort || FILE_PORT);
    }
  } else if (msg.type === 'file-reject') {
    const out = outgoingFiles.get(msg.transferId);
    if (out && out.token === msg.token) {
      outgoingFiles.delete(msg.transferId);
      sendToUI('file:status', { transferId: msg.transferId, status: 'rejected' });
    }
  } else if (msg.type === 'screen-invite') {
    sendToUI('screen:invite', {
      fromIp,
      fromName: msg.fromName || fromIp,
      token: msg.token,
      streamPort: msg.streamPort || SCREEN_PORT,
      sourceName: msg.sourceName || 'Screen'
    });
    notifyUser(`Screen Share from ${msg.fromName || fromIp}`, 'Click View in NexusLAN to watch');
  } else if (msg.type === 'screen-decline') {
    if (activeHostSession && activeHostSession.targetIp === fromIp) {
      sendToUI('screen:event', { kind: 'invite-declined' });
    }
  } else if (msg.type === 'screen-stop') {
    if (viewerScreenSocket) {
      try { viewerScreenSocket.destroy(); } catch {}
      viewerScreenSocket = null;
    }
    sendToUI('screen:event', { kind: 'host-stopped' });
  }
}

function startChatServer() {
  try {
    chatServer = net.createServer((socket) => {
      const fromIp = normalizeIp(socket.remoteAddress);
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.length > 2 * 1024 * 1024) { socket.destroy(); return; }
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try { handleIncomingChat(JSON.parse(line), fromIp, socket); } catch {}
        }
      });
      socket.on('error', () => {});
    });
    chatServer.on('error', (err) => {
      sendToUI('app:notice', `Port ${CHAT_PORT} busy (${err.code}). Close any older NexusLAN window.`);
    });
    chatServer.listen(CHAT_PORT, '0.0.0.0');
  } catch {}
}

// ---------- DIRECT TCP SCREEN SHARE SERVER (PORT 41237) ----------
function broadcastHostControl(obj) {
  if (!activeHostSession || !activeHostSession.sockets.size) return;
  const pkt = packJsonFrame(obj);
  for (const s of activeHostSession.sockets) {
    if (!s.destroyed) {
      try { s.write(pkt); } catch {}
    }
  }
}

function stopHostScreenSession(notifyPeer = true) {
  stopInputHelper();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.setContentProtection(false); } catch {}
  }
  const sess = activeHostSession;
  activeHostSession = null;
  if (sess) {
    for (const s of sess.sockets) {
      try { s.end(packJsonFrame({ type: 'host-stopped' })); } catch {}
      try { s.destroy(); } catch {}
    }
    sess.sockets.clear();
    if (notifyPeer && sess.targetIp) {
      sendTcpJson(sess.targetIp, CHAT_PORT, { type: 'screen-stop', fromId: myId, fromName: myName }).catch(() => {});
    }
  }
}

function startScreenServer() {
  try {
    screenServer = net.createServer((socket) => {
      socket.setNoDelay(true);
      const viewerIp = normalizeIp(socket.remoteAddress);
      let authed = false;

      const parse = createFrameParser((type, payload) => {
        if (type !== 2) return;
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }

        if (!authed) {
          if (msg.type === 'auth' && activeHostSession && msg.token === activeHostSession.token) {
            authed = true;
            activeHostSession.sockets.add(socket);
            try { socket.write(packJsonFrame({ type: 'ctrl-state', allowed: remoteControlEnabled })); } catch {}
            sendToUI('screen:event', {
              kind: 'viewer-connected',
              viewerIp,
              viewerName: msg.viewerName || viewerIp
            });
          } else {
            socket.destroy();
          }
          return;
        }

        if (msg.type === 'input' && remoteControlEnabled) {
          dispatchRemoteInput(msg.cmd);
        } else if (msg.type === 'annot' || msg.type === 'annot-clear') {
          sendToUI('screen:event', { kind: msg.type, data: msg });
        }
      });

      socket.on('data', (chunk) => {
        if (!parse(chunk)) socket.destroy();
      });

      const onEnd = () => {
        if (authed && activeHostSession) {
          activeHostSession.sockets.delete(socket);
          sendToUI('screen:event', { kind: 'viewer-disconnected', count: activeHostSession.sockets.size });
        }
      };
      socket.on('close', onEnd);
      socket.on('error', () => {});
    });

    screenServer.on('error', (err) => {
      sendToUI('app:notice', `Screen port ${SCREEN_PORT} busy (${err.code}).`);
    });
    screenServer.listen(SCREEN_PORT, '0.0.0.0');
  } catch {}
}

// ---------- TCP FILE TRANSFER ----------
function streamFileToPeer(transferId, info, targetIp, targetPort) {
  const socket = net.createConnection({ host: targetIp, port: targetPort });
  const readStream = fs.createReadStream(info.filePath);
  activeSockets.set(transferId, { socket, stream: readStream });
  let sent = 0, started = Date.now(), lastEmit = 0;

  socket.on('connect', () => {
    sendToUI('file:status', { transferId, status: 'transferring' });
    socket.write(JSON.stringify({ transferId, token: info.token }) + '\n');
    readStream.pipe(socket);
  });
  readStream.on('data', (chunk) => {
    sent += chunk.length;
    const now = Date.now();
    if (now - lastEmit > 120 || sent >= info.size) {
      lastEmit = now;
      sendToUI('file:progress', { transferId, sent, total: info.size, speedBps: sent / Math.max(0.1, (now - started) / 1000) });
    }
  });
  socket.on('close', () => {
    const out = outgoingFiles.get(transferId);
    const canceled = out && out.canceled;
    outgoingFiles.delete(transferId);
    activeSockets.delete(transferId);
    if (canceled) sendToUI('file:status', { transferId, status: 'canceled' });
    else if (sent >= info.size) sendToUI('file:status', { transferId, status: 'completed' });
    else sendToUI('file:status', { transferId, status: 'error', error: 'Connection dropped' });
  });
  const onErr = (err) => {
    readStream.destroy(); socket.destroy();
    outgoingFiles.delete(transferId); activeSockets.delete(transferId);
    sendToUI('file:status', { transferId, status: 'error', error: err.message });
  };
  socket.on('error', onErr);
  readStream.on('error', onErr);
}

function startFileServer() {
  try {
    fileServer = net.createServer((socket) => {
      let headerBuf = Buffer.alloc(0), headerParsed = false, info = null, writeStream = null;
      let received = 0, started = Date.now(), lastEmit = 0;

      const cleanup = (status, error) => {
        if (writeStream) { writeStream.end(); writeStream = null; }
        if (info) {
          acceptedIncoming.delete(info.transferId);
          activeSockets.delete(info.transferId);
          sendToUI('file:status', { transferId: info.transferId, status, savePath: status === 'completed' ? info.savePath : undefined, error });
        }
      };
      const handleBytes = (chunk) => {
        if (!writeStream) return;
        received += chunk.length;
        if (!writeStream.write(chunk)) {
          socket.pause();
          writeStream.once('drain', () => socket.resume());
        }
        const now = Date.now();
        if (now - lastEmit > 120 || received >= info.size) {
          lastEmit = now;
          sendToUI('file:progress', { transferId: info.transferId, sent: received, total: info.size, speedBps: received / Math.max(0.1, (now - started) / 1000) });
        }
      };
      socket.on('data', (chunk) => {
        if (headerParsed) return handleBytes(chunk);
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const nl = headerBuf.indexOf(0x0a);
        if (nl === -1) { if (headerBuf.length > 8192) socket.destroy(); return; }
        let header;
        try { header = JSON.parse(headerBuf.subarray(0, nl).toString('utf8')); } catch { socket.destroy(); return; }
        const match = acceptedIncoming.get(header.transferId);
        if (!match || match.token !== header.token) { socket.destroy(); return; }
        headerParsed = true;
        info = { ...match, transferId: header.transferId };
        writeStream = fs.createWriteStream(info.savePath);
        activeSockets.set(info.transferId, { socket, stream: writeStream });
        sendToUI('file:status', { transferId: info.transferId, status: 'transferring' });
        writeStream.on('error', (err) => { socket.destroy(); cleanup('error', err.message); });
        const rest = headerBuf.subarray(nl + 1);
        headerBuf = Buffer.alloc(0);
        if (rest.length > 0) handleBytes(rest);
      });
      socket.on('close', () => {
        if (!info) return;
        if (info.canceled) cleanup('canceled');
        else if (received >= info.size) cleanup('completed');
        else cleanup('error', 'Incomplete transfer');
      });
      socket.on('error', (err) => { if (info) cleanup('error', err.message); });
    });
    fileServer.on('error', () => {});
    fileServer.listen(FILE_PORT, '0.0.0.0');
  } catch {}
}

// ---------- IPC HANDLERS ----------
function registerIpc() {
  ipcMain.handle('self:info', () => getSelfInfo());
  ipcMain.handle('self:set-name', (_e, name) => {
    const clean = String(name || '').trim().slice(0, 40);
    if (clean) {
      myName = clean; saveConfig(); broadcastHello();
      if (tray) tray.setToolTip(`NexusLAN — ${myName} (${getPrimaryIp()})`);
    }
    return getSelfInfo();
  });

  ipcMain.handle('peers:list', () => Array.from(peers.values()));
  ipcMain.handle('peers:refresh', () => {
    broadcastHello();
    for (const p of peers.values()) {
      pingPeer(p.ip, p.port).then((res) => {
        if (res.ok) upsertPeer(p.ip, res.reply, p.manual, res.pingMs);
      });
    }
    return true;
  });
  ipcMain.handle('peers:add-ip', async (_e, rawIp) => {
    const ip = String(rawIp || '').trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return { ok: false, error: 'Enter a valid IPv4 address (e.g. 192.168.1.25)' };
    broadcastHello(ip);
    const res = await pingPeer(ip, CHAT_PORT);
    if (res.ok) { upsertPeer(ip, res.reply, true, res.pingMs); return { ok: true, ip }; }
    return { ok: false, error: res.error || 'No response from NexusLAN on that IP' };
  });

  ipcMain.handle('win:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (win && !win.isDestroyed()) {
      win.blur();
      win.minimize();
      return true;
    }
    return false;
  });
  ipcMain.handle('win:toggle-compact', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    return toggleCompactMode(win);
  });
  ipcMain.handle('win:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (!win || win.isDestroyed()) return false;
    if (isCompact) toggleCompactMode(win);
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    emitWindowState();
    return win.isMaximized();
  });
  ipcMain.handle('win:toggle-pin', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (!win || win.isDestroyed()) return false;
    isPinned = !isPinned;
    win.setAlwaysOnTop(isPinned, isPinned ? 'floating' : 'normal');
    emitWindowState();
    return isPinned;
  });
  ipcMain.handle('win:close', () => { isQuitting = true; app.quit(); return true; });
  ipcMain.handle('win:quit', () => { isQuitting = true; app.quit(); return true; });

  ipcMain.handle('chat:send', async (_e, { toIp, text }) => {
    const msg = { id: crypto.randomUUID(), type: 'chat', fromId: myId, fromName: myName, text: String(text || ''), ts: Date.now() };
    try { await sendTcpJson(toIp, CHAT_PORT, msg); return { ok: true, message: { ...msg, toIp, direction: 'out' } }; }
    catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('chat:broadcast', async (_e, text) => {
    const online = Array.from(peers.values()).filter((p) => p.online);
    const msg = { id: crypto.randomUUID(), type: 'broadcast', fromId: myId, fromName: myName, text: String(text || ''), ts: Date.now() };
    const results = await Promise.allSettled(online.map((p) => sendTcpJson(p.ip, p.port, msg)));
    return { ok: true, delivered: results.filter((r) => r.status === 'fulfilled').length, total: online.length, message: { ...msg, direction: 'out' } };
  });

  ipcMain.handle('file:pick-send', async (_e, peerIp) => {
    const res = await dialog.showOpenDialog(mainWindow, { title: 'Select file to send over LAN', properties: ['openFile'] });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const filePath = res.filePaths[0];
    const stat = fs.statSync(filePath);
    const fileName = path.basename(filePath);
    const transferId = crypto.randomUUID();
    const token = crypto.randomBytes(8).toString('hex');
    outgoingFiles.set(transferId, { filePath, fileName, size: stat.size, peerIp, token, canceled: false });
    try {
      await sendTcpJson(peerIp, CHAT_PORT, { type: 'file-offer', transferId, token, fileName, size: stat.size, fromId: myId, fromName: myName, ts: Date.now() });
      return { ok: true, transferId, fileName, size: stat.size, peerIp };
    } catch (err) {
      outgoingFiles.delete(transferId);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('file:accept', async (_e, transferId) => {
    const offer = incomingOffers.get(transferId);
    if (!offer) return { ok: false, error: 'Offer expired' };
    const res = await dialog.showSaveDialog(mainWindow, { title: 'Save incoming LAN file', defaultPath: path.join(app.getPath('downloads'), path.basename(offer.fileName)) });
    if (res.canceled || !res.filePath) return { canceled: true };
    acceptedIncoming.set(transferId, { savePath: res.filePath, token: offer.token, size: offer.size, fileName: offer.fileName, canceled: false });
    incomingOffers.delete(transferId);
    try {
      await sendTcpJson(offer.fromIp, CHAT_PORT, { type: 'file-accept', transferId, token: offer.token, filePort: FILE_PORT });
      return { ok: true, savePath: res.filePath };
    } catch (err) {
      acceptedIncoming.delete(transferId);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('file:reject', async (_e, transferId) => {
    const offer = incomingOffers.get(transferId);
    if (offer) {
      incomingOffers.delete(transferId);
      sendTcpJson(offer.fromIp, CHAT_PORT, { type: 'file-reject', transferId, token: offer.token }).catch(() => {});
    }
    return { ok: true };
  });

  ipcMain.handle('file:cancel', (_e, transferId) => {
    if (outgoingFiles.has(transferId)) outgoingFiles.get(transferId).canceled = true;
    if (acceptedIncoming.has(transferId)) acceptedIncoming.get(transferId).canceled = true;
    const active = activeSockets.get(transferId);
    if (active) {
      if (active.stream) active.stream.destroy();
      if (active.socket) active.socket.destroy();
    }
    return { ok: true };
  });

  ipcMain.on('file:show-in-folder', (_e, filePath) => {
    if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
  });

  // ---------- SCREEN SHARE IPC (DIRECT TCP) ----------
  ipcMain.handle('screen:get-sources', async () => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } });
      return { ok: true, sources: sources.map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() })) };
    } catch (err) {
      return { ok: false, error: err.message, sources: [] };
    }
  });

  ipcMain.handle('screen:set-source', (_e, sourceId) => {
    pendingScreenSourceId = sourceId;
    return true;
  });

  ipcMain.handle('screen:set-capture-hidden', (event, hidden) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (win && !win.isDestroyed()) {
      try { win.setContentProtection(!!hidden); } catch {}
      return !!hidden;
    }
    return false;
  });

  ipcMain.handle('screen:host-start', async (_e, { targetIp, sourceName }) => {
    stopHostScreenSession(false);
    const token = crypto.randomBytes(12).toString('hex');
    activeHostSession = { token, targetIp, sockets: new Set() };
    try {
      await sendTcpJson(targetIp, CHAT_PORT, {
        type: 'screen-invite',
        fromId: myId,
        fromName: myName,
        token,
        streamPort: SCREEN_PORT,
        sourceName: sourceName || 'Screen'
      });
      return { ok: true };
    } catch (err) {
      stopHostScreenSession(false);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('screen:host-stop', () => {
    stopHostScreenSession(true);
    return true;
  });

  ipcMain.on('screen:frame', (_e, jpegBytes) => {
    if (!activeHostSession || !activeHostSession.sockets.size || !jpegBytes) return;
    const pkt = packFrame(1, jpegBytes);
    for (const s of activeHostSession.sockets) {
      if (!s.destroyed && s.writableLength < 600 * 1024) {
        try { s.write(pkt); } catch {}
      }
    }
  });

  ipcMain.handle('screen:decline', async (_e, hostIp) => {
    sendTcpJson(hostIp, CHAT_PORT, { type: 'screen-decline', fromId: myId, fromName: myName }).catch(() => {});
    return true;
  });

  ipcMain.handle('screen:viewer-connect', (_e, { hostIp, port, token }) => {
    if (viewerScreenSocket) {
      try { viewerScreenSocket.destroy(); } catch {}
      viewerScreenSocket = null;
    }
    return new Promise((resolve) => {
      const sock = net.createConnection({ host: hostIp, port: port || SCREEN_PORT });
      sock.setNoDelay(true);
      sock.setTimeout(6000);
      let resolved = false;

      const finishConnect = (res) => {
        if (resolved) return;
        resolved = true;
        resolve(res);
      };

      const parse = createFrameParser((type, payload) => {
        if (type === 1) {
          sendToUI('screen:frame', payload);
        } else if (type === 2) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.type === 'ctrl-state') {
              sendToUI('screen:event', { kind: 'ctrl-state', allowed: !!msg.allowed });
            } else if (msg.type === 'annot' || msg.type === 'annot-clear') {
              sendToUI('screen:event', { kind: msg.type, data: msg });
            } else if (msg.type === 'host-stopped') {
              sendToUI('screen:event', { kind: 'host-stopped' });
            }
          } catch {}
        }
      });

      sock.on('connect', () => {
        sock.setTimeout(0);
        viewerScreenSocket = sock;
        sock.write(packJsonFrame({ type: 'auth', token, viewerName: myName }));
        sendToUI('screen:event', { kind: 'connected' });
        finishConnect({ ok: true });
      });

      sock.on('data', (chunk) => {
        if (!parse(chunk)) sock.destroy();
      });

      sock.on('timeout', () => {
        sock.destroy();
        finishConnect({ ok: false, error: 'Timed out connecting to port 41237 (check Host Windows Firewall)' });
      });

      sock.on('error', (err) => {
        if (viewerScreenSocket === sock) viewerScreenSocket = null;
        if (!resolved) {
          finishConnect({ ok: false, error: err.message });
        } else {
          sendToUI('screen:event', { kind: 'error', message: err.message });
        }
      });

      sock.on('close', () => {
        if (viewerScreenSocket === sock) {
          viewerScreenSocket = null;
          sendToUI('screen:event', { kind: 'disconnected' });
        }
      });
    });
  });

  ipcMain.handle('screen:viewer-disconnect', () => {
    if (viewerScreenSocket) {
      const s = viewerScreenSocket;
      viewerScreenSocket = null;
      try { s.destroy(); } catch {}
    }
    return true;
  });

  ipcMain.on('screen:control', (_e, obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (viewerScreenSocket && !viewerScreenSocket.destroyed) {
      try { viewerScreenSocket.write(packJsonFrame(obj)); } catch {}
    } else if (activeHostSession && activeHostSession.sockets.size) {
      broadcastHostControl(obj);
    }
  });

  ipcMain.handle('remote:set-enabled', (_e, enabled) => {
    if (enabled) {
      remoteControlEnabled = true;
      startInputHelper();
    } else {
      stopInputHelper();
    }
    broadcastHostControl({ type: 'ctrl-state', allowed: remoteControlEnabled });
    return remoteControlEnabled;
  });
}

app.whenReady().then(() => {
  loadConfig();
  registerIpc();
  createWindow();
  startChatServer();
  startFileServer();
  startScreenServer();
  startUdpDiscovery();
});

app.on('before-quit', () => {
  isQuitting = true;
  stopHostScreenSession(true);
  if (viewerScreenSocket) { try { viewerScreenSocket.destroy(); } catch {} }
  broadcastBye();
  clearInterval(helloInterval);
  clearInterval(cleanupInterval);
  try { udpSocket && udpSocket.close(); } catch {}
  try { chatServer && chatServer.close(); } catch {}
  try { fileServer && fileServer.close(); } catch {}
  try { screenServer && screenServer.close(); } catch {}
});
