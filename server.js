const https = require('https');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 8000;
const XRAY_PORT = 10001;
const UUID = process.env.VLESS_UUID || 'b3d7f2a4-9c1e-4f6a-8d2b-5e7a1c9f04d6';
const XRAY_URL = 'https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-linux-64.zip';

const state = {
  startedAt: new Date().toISOString(),
  port: PORT,
  xrayPort: XRAY_PORT,
  download: 'pending',
  xray: 'starting',
  xrayPid: null,
  selfTest: null,
  upgrades: 0,
  lastUpgrade: null,
  lastError: null
};

function download(url, redirects) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'uppcoder-node' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        return resolve(download(res.headers.location, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('download failed: HTTP ' + res.statusCode));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

function extractFromZip(buf, name) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip end record not found');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const fname = buf.toString('utf8', off + 46, off + 46 + nlen);
    if (fname === name) {
      const lnlen = buf.readUInt16LE(lho + 26);
      const lelen = buf.readUInt16LE(lho + 28);
      const start = lho + 30 + lnlen + lelen;
      const data = buf.subarray(start, start + csize);
      return method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    }
    off += 46 + nlen + elen + clen;
  }
  throw new Error(name + ' not found in zip');
}

function selfTest() {
  const sock = net.connect(XRAY_PORT, '127.0.0.1');
  let buf = '';
  sock.setTimeout(5000);
  sock.on('connect', () => {
    sock.write('GET /vless HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  });
  sock.on('data', (d) => {
    buf += d.toString('latin1');
    const line = buf.split('\r\n')[0];
    state.selfTest = { at: new Date().toISOString(), statusLine: line };
    sock.destroy();
  });
  sock.on('timeout', () => { state.selfTest = { at: new Date().toISOString(), statusLine: 'timeout' }; sock.destroy(); });
  sock.on('error', (err) => { state.selfTest = { at: new Date().toISOString(), statusLine: 'error: ' + err.message }; });
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/__diag') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state, null, 2));
    return;
  }
  if (pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  state.upgrades += 1;
  state.lastUpgrade = { at: new Date().toISOString(), url: req.url, host: req.headers.host || null, result: 'pending' };
  if (pathname !== '/vless' && pathname !== '/vless/') {
    state.lastUpgrade.result = 'rejected: bad path';
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const upstream = net.connect(XRAY_PORT, '127.0.0.1');
  upstream.on('connect', () => {
    let lines = 'GET /vless HTTP/1.1\r\n';
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = name.toLowerCase() === 'host' ? '127.0.0.1' : req.rawHeaders[i + 1];
      lines += name + ': ' + value + '\r\n';
    }
    lines += '\r\n';
    upstream.write(lines);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  let captured = false;
  upstream.on('data', (d) => {
    if (!captured) {
      captured = true;
      state.lastUpgrade.result = d.toString('latin1').split('\r\n')[0];
    }
  });
  upstream.on('error', (err) => {
    state.lastUpgrade.result = 'upstream error: ' + err.message;
    socket.destroy();
  });
  socket.on('error', () => upstream.destroy());
});

server.listen(PORT, () => {
  console.log('Front server listening on port ' + PORT);
});

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-'));
  let zip;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log('Downloading Xray-core, attempt ' + attempt);
      zip = await download(XRAY_URL, 5);
      state.download = 'ok';
      break;
    } catch (err) {
      console.error('Download error: ' + err.message);
      state.download = 'error: ' + err.message;
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  const binPath = path.join(dir, 'xray');
  fs.writeFileSync(binPath, extractFromZip(zip, 'xray'));
  fs.chmodSync(binPath, 0o755);
  const config = {
    log: { loglevel: 'warning' },
    inbounds: [{
      listen: '127.0.0.1',
      port: XRAY_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID }], decryption: 'none' },
      streamSettings: { network: 'ws', wsSettings: { path: '/vless' } }
    }],
    outbounds: [{ protocol: 'freedom', tag: 'direct' }]
  };
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));
  console.log('Starting Xray VLESS+WS on 127.0.0.1:' + XRAY_PORT + ', path /vless');
  const run = () => {
    const child = spawn(binPath, ['run', '-c', cfgPath], { stdio: 'inherit' });
    state.xray = 'running';
    state.xrayPid = child.pid;
    setTimeout(selfTest, 2000);
    child.on('exit', (code) => {
      state.xray = 'exited: ' + code;
      state.lastError = 'xray exited with code ' + code;
      console.error('xray exited with code ' + code + ', restarting in 2s');
      setTimeout(run, 2000);
    });
    child.on('error', (err) => {
      state.xray = 'spawn error';
      state.lastError = err.message;
      console.error('xray spawn error: ' + err.message + ', restarting in 2s');
      setTimeout(run, 2000);
    });
  };
  run();
}

main().catch((err) => {
  state.xray = 'fatal';
  state.lastError = err.message;
  console.error('Fatal: ' + err.message);
});
