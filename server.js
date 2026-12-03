const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 8000;
const UUID = process.env.VLESS_UUID || crypto.randomUUID();
const XRAY_URL = 'https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-linux-64.zip';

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

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-'));
  let zip;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log('Downloading Xray-core, attempt ' + attempt);
      zip = await download(XRAY_URL, 5);
      break;
    } catch (err) {
      console.error('Download error: ' + err.message);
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
      port: PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID }], decryption: 'none' },
      streamSettings: { network: 'ws', wsSettings: { path: '/vless' } }
    }],
    outbounds: [{ protocol: 'freedom', tag: 'direct' }]
  };
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));
  console.log('Starting Xray VLESS+WS on port ' + PORT + ', path /vless');
  console.log('VLESS_UUID=' + UUID);
  const run = () => {
    const child = spawn(binPath, ['run', '-c', cfgPath], { stdio: 'inherit' });
    child.on('exit', (code) => {
      console.error('xray exited with code ' + code + ', restarting in 2s');
      setTimeout(run, 2000);
    });
    child.on('error', (err) => {
      console.error('xray spawn error: ' + err.message + ', restarting in 2s');
      setTimeout(run, 2000);
    });
  };
  run();
}

main().catch((err) => {
  console.error('Fatal: ' + err.message);
  process.exit(1);
});
