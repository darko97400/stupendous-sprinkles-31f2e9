const { X509Certificate, createHash, verify } = require('node:crypto');
const { rootCertificates } = require('node:tls');
const intermediateDer = require('./game-center-intermediate.cjs');

const BUNDLE = 'com.xfxstudio.projectsios';
const MAX_AGE_MS = 5 * 60_000;
const APPLE_KEY_HOSTS = new Set(['static.gc.apple.com', 'gc.apple.com', 'sandbox.gc.apple.com']);
const INTERMEDIATE = new X509Certificate(Buffer.from(intermediateDer, 'base64'));
const ROOT = rootCertificates.map(pem => new X509Certificate(pem))
  .find(certificate => /^CN=DigiCert Trusted Root G4$/m.test(certificate.subject));

function safeKeyUrl(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && APPLE_KEY_HOSTS.has(url.hostname) &&
      !url.port && !url.username && !url.password && !url.hash && !url.search &&
      /^\/public-key\/[A-Za-z0-9-]+\.cer$/.test(url.pathname) ? url : null;
  } catch {
    return null;
  }
}

function decode(value, min, max) {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length >= min && bytes.length <= max && bytes.toString('base64') === value ? bytes : null;
}

function validIdentity({ teamPlayerId, publicKeyUrl, signature, salt, timestamp }) {
  return typeof teamPlayerId === 'string' && teamPlayerId.length >= 3 && teamPlayerId.length <= 256 &&
    !/[\p{C}\s]/u.test(teamPlayerId) && typeof timestamp === 'string' && /^\d{13}$/.test(timestamp) &&
    Boolean(safeKeyUrl(publicKeyUrl) && decode(signature, 128, 1024) && decode(salt, 4, 128));
}

function isCurrent(cert, now) {
  return now >= Date.parse(cert.validFrom) && now <= Date.parse(cert.validTo);
}

function trustedSigningKey(cert, now) {
  if (!ROOT || !ROOT.ca || !INTERMEDIATE.ca || cert.ca ||
      !/^O=Apple Inc\.?$/m.test(cert.subject) ||
      ![ROOT, INTERMEDIATE, cert].every(item => isCurrent(item, now)) ||
      !INTERMEDIATE.checkIssued(ROOT) || !INTERMEDIATE.verify(ROOT.publicKey) ||
      !cert.checkIssued(INTERMEDIATE) || !cert.verify(INTERMEDIATE.publicKey) ||
      cert.publicKey.asymmetricKeyType !== 'rsa') return null;
  return cert.publicKey;
}

function createSigningKeyLoader(fetchKey = fetch) {
  const cached = new Map();
  return async (url, now) => {
    const known = cached.get(url.href);
    if (known?.until > now) return known.key;
    const response = await fetchKey(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!response.ok || !response.body) throw new Error('Game Center certificate unavailable');
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16_384) {
          await reader.cancel();
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    const cert = new X509Certificate(Buffer.concat(chunks));
    const key = trustedSigningKey(cert, now);
    if (key) {
      const age = Number(response.headers.get('cache-control')?.match(/\bmax-age=(\d+)/)?.[1]);
      const until = Math.min(Date.parse(cert.validTo), now + (Number.isFinite(age) ? age : 300) * 1000);
      if (cached.size >= 16) cached.clear();
      cached.set(url.href, { key, until });
    }
    return key;
  };
}

function createGameCenterAuthenticate({ loadSigningKey = createSigningKeyLoader() } = {}) {
  return async (request, clock) => {
    if (!validIdentity(request)) return null;
    const now = clock.getTime();
    const timestamp = Number(request.timestamp);
    if (timestamp < now - MAX_AGE_MS || timestamp > now + 30_000) return null;
    const key = await loadSigningKey(safeKeyUrl(request.publicKeyUrl), now);
    if (!key) return null;
    const time = Buffer.alloc(8);
    time.writeBigUInt64BE(BigInt(request.timestamp));
    const signed = Buffer.concat([
      Buffer.from(request.teamPlayerId, 'utf8'), Buffer.from(BUNDLE, 'utf8'),
      time, decode(request.salt, 4, 128)
    ]);
    if (!verify('RSA-SHA256', signed, key, decode(request.signature, 128, 1024))) return null;
    return createHash('sha256').update(request.teamPlayerId).digest('hex');
  };
}

function proofId({ signature }) {
  return createHash('sha256').update(signature).digest('hex');
}

module.exports = { createGameCenterAuthenticate, proofId, validIdentity };
