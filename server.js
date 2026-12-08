// keystone-room —— 为 PaaS 容器「房间」优化的极简 VLESS 节点。
// 单文件、单依赖（ws）。只有 HTTPS/WS 一扇门，所以只跑 VLESS+WS；
// 设计讲究：直通管道、两端 TCP_NODELAY、不加缓冲 —— 这就是「我们的 Hy2」脾气。
'use strict';

const http = require('http');
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const UUID_STR = (process.env.u || process.env.UUID || '').trim().toLowerCase();
const WS_PATH = process.env.WS_PATH || '/';
const SUB_HOST = (process.env.SUB_HOST || '').trim();

if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(UUID_STR)) {
  console.error('缺少或不合法的 UUID：请设置环境变量 u（或 UUID）');
  process.exit(1);
}
const UID_BYTES = Buffer.from(UUID_STR.replace(/-/g, ''), 'hex');

// ---------- 优选目录 ----------
// 优先级：环境变量 yx（自己实测的优选）> preferred-catalog.json（自己改的目录）> 启动时随机生成。
// 出厂默认走随机：从 Cloudflare 的 anycast 大段里现抽 6 条，每次启动只抽一次、进程内固定，
// 重启再换一批 —— 避免所有部署共用一份写死的门牌（一样的指纹、一样的拥堵）。
// 想要稳定且贴合自己线路的优选，请设 yx 或改目录文件，那才是正道。
// 把 yx 设成 off（或 none）= 明确关掉优选：订阅只出 Native 一条。

const CF_POOLS = [
  () => `104.${16 + rnd(8)}.${rnd(256)}.${1 + rnd(254)}`, // 104.16.0.0/13
  () => `172.${64 + rnd(8)}.${rnd(256)}.${1 + rnd(254)}`, // 172.64.0.0/13
  () => `162.159.${rnd(256)}.${1 + rnd(254)}`, // 162.159.0.0/16
  () => `188.114.${96 + rnd(16)}.${1 + rnd(254)}`, // 188.114.96.0/20
];
function rnd(n) { return Math.floor(Math.random() * n); }

function randomCatalog() {
  const seen = new Set();
  const out = [];
  while (out.length < 6) {
    const address = CF_POOLS[rnd(CF_POOLS.length)]();
    if (seen.has(address)) continue;
    seen.add(address);
    out.push({ address, port: 443, name: `RND-${String(out.length + 1).padStart(2, '0')}` });
  }
  return out;
}

let catalogCache = null;
function loadCatalog() {
  if (catalogCache) return catalogCache;
  // 环境变量 yx 优先：逗号分隔 addr[:port][#name]，设了就替代目录
  const yx = (process.env.yx || process.env.YX || '').trim(); // 有的平台（如 Enzonic）强制变量名大写，大小写都认
  if (/^(off|none)$/i.test(yx)) { catalogCache = []; return catalogCache; } // 明确关掉优选，只出 Native
  if (yx) {
    catalogCache = yx.split(',').map((s) => s.trim()).filter(Boolean).map((item, i) => {
      const [addrPart, name] = item.split('#');
      const m = addrPart.match(/^(.+):(\d+)$/);
      return {
        address: m ? m[1] : addrPart,
        port: m ? parseInt(m[2], 10) : 443,
        name: name || `YX-${String(i + 1).padStart(2, '0')}`,
      };
    });
    return catalogCache;
  }
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'preferred-catalog.json'), 'utf8');
    const list = JSON.parse(raw);
    if (Array.isArray(list)) {
      const entries = list
        .filter((e) => e && e.address)
        .map((e) => ({ address: e.address, port: e.port || 443, name: e.name || e.address }));
      if (entries.length) { catalogCache = entries; return catalogCache; }
    }
  } catch (_) { /* 目录读不到或为空：走随机生成 */ }
  catalogCache = randomCatalog();
  return catalogCache;
}

// ---------- HTTP 层 ----------

function homePage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Notes App</title>
<style>
  body { margin:0; font-family: Georgia, "Times New Roman", serif; background:#f5f2ec; color:#33302a; }
  .wrap { max-width:520px; margin:12vh auto; padding:0 18px; }
  .card { background:#fffdf8; border-top:4px solid #8a7f5c; border-radius:4px; padding:26px 30px; box-shadow:0 1px 4px rgba(0,0,0,.10); }
  h1 { font-size:19px; margin:0 0 6px; }
  p { font-size:14.5px; line-height:1.65; color:#5c574c; }
  .foot { color:#a39a83; font-size:12px; margin-top:16px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>Notes</h1>
    <p>A small personal notebook. Everything is running normally.</p>
    <p class="foot">Last synced just now.</p>
  </div>
</div>
</body>
</html>`;
}

function subPage(host) {
  const subUrl = `https://${host}/${UUID_STR}/sub`;
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Subscription</title></head>
<body style="font-family:monospace;padding:24px">
<p>Subscription URL:</p>
<p><a href="${subUrl}">${subUrl}</a></p>
</body>
</html>`;
}

function nodeLink(host, entry) {
  const addr = entry.address.includes(':') && !entry.address.startsWith('[')
    ? `[${entry.address}]` : entry.address;
  const wsPath = `${WS_PATH}?ed=2048`;
  return (
    `vless://${UUID_STR}@${addr}:${entry.port}?encryption=none&security=tls` +
    `&sni=${host}&fp=chrome&type=ws&host=${host}&path=${encodeURIComponent(wsPath)}` +
    `#${encodeURIComponent('KR-' + entry.name)}`
  );
}

function buildSubscription(host) {
  const entries = [{ address: host, port: 443, name: 'Native' }, ...loadCatalog()];
  return Buffer.from(entries.map((e) => nodeLink(host, e)).join('\n'), 'utf8').toString('base64');
}

function requestHost(req) {
  if (SUB_HOST) return SUB_HOST;
  return (req.headers.host || '').split(':')[0];
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch (_) { pathname = '/'; }

  if (pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(homePage());
    return;
  }
  if (pathname === `/${UUID_STR}`) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(subPage(requestHost(req)));
    return;
  }
  if (pathname === `/${UUID_STR}/sub`) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(buildSubscription(requestHost(req)));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not Found');
});

// ---------- WebSocket 隧道 ----------

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch (_) { pathname = ''; }
  if (pathname !== WS_PATH) { socket.destroy(); return; }
  socket.setNoDelay(true); // 客户端这一腿也关 Nagle
  const earlyData = req.headers['sec-websocket-protocol'] || '';
  wss.handleUpgrade(req, socket, head, (ws) => runSession(ws, earlyData));
});

// VLESS 头解析：与自家 cf-keystone worker.js 同一套路（缓冲攒够再解析）
function runSession(ws, earlyDataB64) {
  const chunks = [];
  if (earlyDataB64) {
    try {
      const first = String(earlyDataB64).split(',')[0].trim();
      if (first) chunks.push(Buffer.from(first, 'base64url'));
    } catch (_) { /* 坏的 early data 直接忽略，后续消息还能救 */ }
  }

  let buffer = Buffer.concat(chunks);
  let parsed = false;
  let cleanup = () => {};

  const onMessage = (data) => {
    if (parsed) return; // 解析完成后，消息由管道处理器接管
    buffer = Buffer.concat([buffer, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
    tryParse();
  };
  ws.on('message', onMessage);

  function tryParse() {
    // 头最小长度：1(版本)+16(UUID)+1(附加长度)+1(命令)+2(端口)+1(地址类型)
    if (buffer.length < 22) return;
    const version = buffer[0];
    if (!buffer.subarray(1, 17).equals(UID_BYTES)) {
      ws.close(); // UUID 不对：立即断开，不给任何数据
      return;
    }
    const optLen = buffer[17];
    const cmdIndex = 18 + optLen;
    if (buffer.length < cmdIndex + 4) return;
    const command = buffer[cmdIndex];
    const port = buffer.readUInt16BE(cmdIndex + 1);
    const addrType = buffer[cmdIndex + 3];
    let idx = cmdIndex + 4;
    let host;
    if (addrType === 1) {
      if (buffer.length < idx + 4) return;
      host = Array.from(buffer.subarray(idx, idx + 4)).join('.');
      idx += 4;
    } else if (addrType === 2) {
      if (buffer.length < idx + 1) return;
      const len = buffer[idx];
      if (buffer.length < idx + 1 + len) return;
      host = buffer.subarray(idx + 1, idx + 1 + len).toString('utf8');
      idx += 1 + len;
    } else if (addrType === 3) {
      if (buffer.length < idx + 16) return;
      const parts = [];
      for (let i = 0; i < 16; i += 2) parts.push(buffer.readUInt16BE(idx + i).toString(16));
      host = parts.join(':');
      idx += 16;
    } else {
      ws.close();
      return;
    }

    parsed = true;
    ws.removeListener('message', onMessage);
    const rest = buffer.subarray(idx);
    if (command === 1) cleanup = pipeTcp(ws, version, host, port, rest);
    else if (command === 2) cleanup = pipeUdp(ws, version, host, port, rest);
    else ws.close();
  }

  ws.on('close', () => cleanup());
  ws.on('error', () => cleanup());
  if (buffer.length) tryParse();
}

// TCP：直通管道，两端不缓冲、不加工
function pipeTcp(ws, version, host, port, firstPayload) {
  const remote = net.connect({ host, port });
  remote.setNoDelay(true);

  const sendToClient = (chunk) => {
    if (ws.readyState === 1) ws.send(chunk);
  };

  remote.on('connect', () => {
    // 先回 2 字节 VLESS 响应头，有些客户端等到它才肯发后续数据
    if (ws.readyState === 1) ws.send(Buffer.from([version, 0]));
    if (firstPayload.length) remote.write(firstPayload);
  });
  remote.on('data', sendToClient);
  remote.on('error', () => { try { ws.close(); } catch (_) {} });
  remote.on('close', () => { try { ws.close(); } catch (_) {} });

  const onMsg = (data) => { if (!remote.destroyed) remote.write(data); };
  ws.on('message', onMsg);

  return () => {
    ws.removeListener('message', onMsg);
    remote.destroy();
  };
}

// UDP：只转发 53 端口（DNS），其余一律不理 —— 房间规矩，也是平台规矩
function pipeUdp(ws, version, host, port, firstPayload) {
  if (port !== 53) { try { ws.close(); } catch (_) {} return () => {}; }

  const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
  let headerSent = false;
  let pending = firstPayload && firstPayload.length ? firstPayload : null;

  const frame = (payload) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(payload.length, 0);
    return Buffer.concat([len, payload]);
  };

  sock.on('message', (msg) => {
    if (ws.readyState !== 1) return;
    if (!headerSent) {
      headerSent = true;
      ws.send(Buffer.concat([Buffer.from([version, 0]), frame(msg)]));
    } else {
      ws.send(frame(msg));
    }
  });
  sock.on('error', () => { try { ws.close(); } catch (_) {} });

  // VLESS UDP 分包：每包 = 2 字节长度 + 内容；包可能跨消息切开，用缓冲拼接
  let stream = Buffer.alloc(0);
  const feed = (data) => {
    stream = Buffer.concat([stream, data]);
    while (stream.length >= 2) {
      const len = stream.readUInt16BE(0);
      if (stream.length < 2 + len) break;
      const packet = stream.subarray(2, 2 + len);
      stream = stream.subarray(2 + len);
      sock.send(packet, port, host);
    }
  };
  if (pending) feed(pending);

  const onMsg = (data) => feed(Buffer.isBuffer(data) ? data : Buffer.from(data));
  ws.on('message', onMsg);

  return () => {
    ws.removeListener('message', onMsg);
    try { sock.close(); } catch (_) {}
  };
}

server.listen(PORT, () => {
  console.log(`keystone-room listening on :${PORT} (ws path ${WS_PATH})`);
});
