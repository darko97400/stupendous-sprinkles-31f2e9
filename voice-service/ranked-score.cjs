const MAX_SCORE = 5000;
const CLIENT_ID = /^[0-9a-f]{32}$/;

function reply(status, code) {
  return Response.json(status === 200 ? { ok: true } : { ok: false, code }, {
    status,
    headers: { 'Cache-Control': 'no-store' }
  });
}

function displayName(value, playerId) {
  const cleaned = typeof value === 'string'
    ? value.normalize('NFC').replace(/[\p{C}<>&|]/gu, '').replace(/\s+/gu, ' ').trim()
    : '';
  return Array.from(cleaned).slice(0, 24).join('') || `Commander_${playerId.slice(-4)}`;
}

function addScore(old, request, now, { platform, sequenceField }, playerId) {
  const monthKey = now.slice(0, 7);
  const next = { ...old };
  const sameMonth = next.monthKey === monthKey;
  next.monthKey = monthKey;
  next.platform = platform;
  next.displayName = displayName(request.displayName, playerId);
  next.robotsDestroyedTotal = (next.robotsDestroyedTotal || 0) + request.score;
  next.robotsDestroyedMonth = (sameMonth ? next.robotsDestroyedMonth || 0 : 0) + request.score;
  next.runsCount = (next.runsCount || 0) + 1;
  next.runsCountMonth = (sameMonth ? next.runsCountMonth || 0 : 0) + 1;
  next.bestRun = Math.max(next.bestRun || 0, request.score);
  next.bestRunMonth = Math.max(sameMonth ? next.bestRunMonth || 0 : 0, request.score);
  next.createdAt ||= now;
  next.updatedAt = now;
  next.lastGameVersion = String(request.gameVersion || '').slice(0, 24);
  next[sequenceField] = { ...next[sequenceField], [request.clientId]: request.sequence };
  return next;
}

function createRankedScoreHandler({ authenticate, getStore, validateIdentity, platform, sequenceField,
  authError, getProofId, clock = () => new Date() }) {
  return async request => {
    if (request.method !== 'POST') return reply(405, 'method_not_allowed');
    let payload;
    try {
      if (!request.body) return reply(400, 'invalid_payload');
      const reader = request.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 8192) {
            await reader.cancel();
            return reply(413, 'payload_too_large');
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(400, 'invalid_payload');
    }
    if (!payload || !validateIdentity(payload) ||
        typeof payload.clientId !== 'string' || !CLIENT_ID.test(payload.clientId) ||
        !Number.isSafeInteger(payload.sequence) || payload.sequence < 1 ||
        !Number.isInteger(payload.score) || payload.score < 1 || payload.score > MAX_SCORE) {
      return reply(400, 'invalid_score');
    }
    try {
      const instant = clock();
      const playerId = await authenticate(payload, instant);
      if (!playerId) return reply(401, authError);
      const store = getStore();
      const key = `player:${platform}:${playerId}`;
      const proofId = getProofId?.(payload);
      for (let attempt = 0; attempt < 5; attempt++) {
        const existing = await store.getWithMetadata(key, { type: 'json' });
        const high = existing?.data[sequenceField]?.[payload.clientId];
        if (high !== undefined) {
          if (payload.sequence <= high) return reply(200);
          if (payload.sequence !== high + 1) return reply(409, 'out_of_order');
        }
        if (proofId && existing?.data.proofs?.[proofId] > instant.getTime())
          return reply(401, authError);
        if (existing && !existing.etag) return reply(503, 'retry');
        const options = existing ? { onlyIfMatch: existing.etag } : { onlyIfNew: true };
        const next = addScore(existing?.data, payload, instant.toISOString(), { platform, sequenceField }, playerId);
        if (proofId) {
          next.proofs = Object.fromEntries(Object.entries(next.proofs || {}).filter(([, expiry]) => expiry > instant.getTime()));
          next.proofs[proofId] = instant.getTime() + 10 * 60_000;
        }
        const write = await store.setJSON(key, next, options);
        if (write.modified) {
          const confirmed = await store.getWithMetadata(key, { type: 'json' });
          if (confirmed?.data[sequenceField]?.[payload.clientId] >= payload.sequence)
            return reply(200);
          return reply(503, 'retry');
        }
      }
      return reply(503, 'retry');
    } catch {
      return reply(503, 'retry');
    }
  };
}

module.exports = { createRankedScoreHandler };
