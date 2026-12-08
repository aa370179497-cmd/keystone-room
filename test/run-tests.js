// 本地验收：起真服务、真客户端，逐项验活。跑法：npm test（或 node test/run-tests.js）
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const WebSocket = require('ws');

const TEST_UUID = '11111111-2222-3333-4444-555555555555';
const WRONG_UUID = '99999999-8888-7777-6666-555555555555';
const PORT = 18080;
const ECHO_PORT = 18081;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function report(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function uuidBytes(uuid) {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

function vlessHeader(uuid, command, host, port) {
  const parts = [Buffer.from([0]), uuidBytes(uuid), Buffer.from([0, command])];
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  parts.push(portBuf);
  if (net.isIPv4(host)) {
    parts.push(Buffer.from([1]), Buffer.from(host.split('.').map(Number)));
  } else {
    const name = Buffer.from(host, 'utf8');
    parts.push(Buffer.from([2, name.length]), name);
  }
  return Buffer.concat(parts);
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

// 通用 WS 客户端：连接后执行 sendFn，收集字节直到满足 doneFn 或超时
function wsSession({ protocols, sendFn, doneFn, timeoutMs = 6000 }) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/`, protocols ? [protocols] : []);
    let received = Buffer.alloc(0);
    let closed = false;
    const timer = setTimeout(() => finish(), timeoutMs);
    function finish() {
      clearTimeout(timer);
      try { ws.terminate(); } catch (_) {}
      resolve({ received, closed });
    }
    ws.on('open', () => { if (sendFn) sendFn(ws); });
    ws.on('message', (data) => {
      received = Buffer.concat([received, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
      if (doneFn && doneFn(received)) finish();
    });
    ws.on('close', () => { closed = true; finish(); });
    ws.on('error', () => { closed = true; finish(); });
  });
}

async function testA() {
  const payload = Buffer.from('hello-room-12345');
  const msg = Buffer.concat([vlessHeader(TEST_UUID, 1, '127.0.0.1', ECHO_PORT), payload]);
  const { received } = await wsSession({
    sendFn: (ws) => ws.send(msg),
    doneFn: (buf) => buf.length >= 2 + payload.length,
  });
  const ok = received.length >= 2 + payload.length
    && received[0] === 0 && received[1] === 0
    && received.subarray(2, 2 + payload.length).equals(payload);
  report('A TCP 隧道回显', ok, `收到 ${received.length} 字节，头=[${received[0]},${received[1]}]`);
}

async function testB() {
  const msg = Buffer.concat([vlessHeader(WRONG_UUID, 1, '127.0.0.1', ECHO_PORT), Buffer.from('x')]);
  const { received } = await wsSession({
    sendFn: (ws) => ws.send(msg),
    timeoutMs: 3000,
  });
  report('B 错误 UUID 拒绝', received.length === 0, `收到 ${received.length} 字节（应为 0）`);
}

let firstSubText = '';
async function testC() {
  const { status, body } = await httpGet(`${BASE}/${TEST_UUID}/sub`);
  const decoded = Buffer.from(body.trim(), 'base64').toString('utf8');
  firstSubText = decoded;
  const lines = decoded.split('\n').filter(Boolean);
  const ok = status === 200
    && decoded.includes('vless://')
    && decoded.includes(TEST_UUID)
    && decoded.includes('KR-Native')
    && decoded.includes('KR-RND-01')
    && lines.length === 7;
  report('C 订阅内容（随机优选）', ok, `HTTP ${status}，节点 ${lines.length} 条`);
  if (lines[1]) console.log('     随机首条：' + lines[1].slice(0, 110) + '...');
}

async function testD() {
  const payload = Buffer.from('early-data-6789');
  const msg = Buffer.concat([vlessHeader(TEST_UUID, 1, '127.0.0.1', ECHO_PORT), payload]);
  const protocol = msg.toString('base64url').replace(/=+$/, '');
  const { received } = await wsSession({
    protocols: protocol,
    sendFn: null, // 什么都不发，全靠 early data
    doneFn: (buf) => buf.length >= 2 + payload.length,
  });
  const ok = received.length >= 2 + payload.length
    && received[0] === 0 && received[1] === 0
    && received.subarray(2, 2 + payload.length).equals(payload);
  report('D Early Data 隧道', ok, `收到 ${received.length} 字节`);
}

function dnsQuery() {
  const q = Buffer.alloc(12 + 13 + 4);
  q.writeUInt16BE(0x1234, 0); // ID
  q.writeUInt16BE(0x0100, 2); // RD
  q.writeUInt16BE(1, 4);      // QDCOUNT
  let off = 12;
  for (const label of ['example', 'com']) {
    q[off++] = label.length;
    q.write(label, off); off += label.length;
  }
  q[off++] = 0;
  q.writeUInt16BE(1, off);     // A
  q.writeUInt16BE(1, off + 2); // IN
  return q;
}

async function testE() {
  const query = dnsQuery();
  const framed = Buffer.concat([Buffer.from([0, query.length]), query]);
  const { received } = await wsSession({
    sendFn: (ws) => {
      ws.send(vlessHeader(TEST_UUID, 2, '8.8.8.8', 53));
      ws.send(framed);
    },
    doneFn: (buf) => buf.length >= 4 + 12,
    timeoutMs: 9000,
  });
  let ok = false;
  let detail = `收到 ${received.length} 字节`;
  if (received.length >= 4) {
    const len = received.readUInt16BE(2);
    const dns = received.subarray(4, 4 + len);
    if (dns.length >= 12) {
      const id = dns.readUInt16BE(0);
      const an = dns.readUInt16BE(6);
      ok = id === 0x1234 && an >= 1;
      detail += `，DNS ID=0x${id.toString(16)}，应答数=${an}`;
    }
  }
  report('E UDP DNS 转发', ok, detail);
}

function startServer(extraEnv = {}) {
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), u: TEST_UUID, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('服务启动超时')), 8000);
    child.stdout.on('data', (d) => {
      if (String(d).includes('listening')) { clearTimeout(to); resolve(child); }
    });
  });
}

async function testF() {
  const { status, body } = await httpGet(`${BASE}/${TEST_UUID}/sub`);
  const decoded = Buffer.from(body.trim(), 'base64').toString('utf8');
  const lines = decoded.split('\n').filter(Boolean);
  const ok = status === 200
    && lines.length === 3
    && decoded.includes('KR-TEST-A')
    && decoded.includes('@1.2.3.4:443')
    && decoded.includes('KR-TEST-B')
    && decoded.includes('@5.6.7.8:8443');
  report('F YX/yx 自定义优选', ok, `节点 ${lines.length} 条`);
}

async function testH() {
  const { status, body } = await httpGet(`${BASE}/${TEST_UUID}/sub`);
  const decoded = Buffer.from(body.trim(), 'base64').toString('utf8');
  const lines = decoded.split('\n').filter(Boolean);
  const ok = status === 200
    && lines.length === 1
    && decoded.includes('KR-Native')
    && !decoded.includes('KR-RND')
    && !decoded.includes('KR-YX');
  report('H YX=off 只出 Native', ok, `节点 ${lines.length} 条`);
}

async function testG() {
  const { status, body } = await httpGet(`${BASE}/${TEST_UUID}/sub`);
  const decoded = Buffer.from(body.trim(), 'base64').toString('utf8');
  const addrs = (s) => s.split('\n').filter(Boolean).slice(1).map((l) => l.split('@')[1].split(':')[0]).sort().join(',');
  const ok = status === 200 && decoded.includes('KR-RND-01') && addrs(decoded) !== addrs(firstSubText);
  report('G 重启换一批随机优选', ok, ok ? '与首次启动不同' : '与首次启动相同（异常）');
}

async function main() {
  // 本地回显服务器（TCP 测试靶子）
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(ECHO_PORT, '127.0.0.1', r));

  let child = await startServer();
  try {
    await testA();
    await testB();
    await testC();
    await testD();
    await testE();
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
  }

  // F：带 yx 重启，订阅应只出自填优选
  child = await startServer({ YX: '1.2.3.4#TEST-A,5.6.7.8:8443#TEST-B' }); // 用大写 YX 验 Enzonic 这类强制大写的平台
  try { await testF(); } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
  }

  // G：不带 yx 再重启，随机优选应与首次不同
  child = await startServer();
  try { await testG(); } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
  }

  // H：YX=off 重启，订阅应只剩 Native 一条
  child = await startServer({ YX: 'off' });
  try { await testH(); } finally { child.kill(); }

  echo.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
