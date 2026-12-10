const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes, sign } = require('node:crypto');
const { createRankedScoreHandler } = require('../voice-service/ranked-score.cjs');
const gameCenter = require('../voice-service/game-center-score.cjs');

const now = new Date('2026-12-10T18:00:00Z');
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

function signedPayload(fields = {}, bundle = 'com.xfxstudio.projectsios') {
  const payload = {
    teamPlayerId: 'T:Player-test',
    displayName: 'Mon Pseudo',
    publicKeyUrl: 'https://static.gc.apple.com/public-key/gc-prod-test.cer',
    timestamp: String(now.getTime()),
    clientId: 'a'.repeat(32), sequence: 1, score: 12, ...fields
  };
  const timestamp = Buffer.alloc(8);
  timestamp.writeBigUInt64BE(BigInt(payload.timestamp));
  // GameKit compatibility includes its four-byte salt.
  const salt = randomBytes(4);
  payload.salt = salt.toString('base64');
  payload.signature = sign('RSA-SHA256', Buffer.concat([
    Buffer.from(payload.teamPlayerId), Buffer.from(bundle), timestamp, salt
  ]), privateKey).toString('base64');
  return payload;
}

function setup() {
  const entries = new Map();
  let writes = 0;
  const authenticate = gameCenter.createGameCenterAuthenticate({ loadSigningKey: async () => publicKey });
  const handler = createRankedScoreHandler({
    platform: 'gamecenter', sequenceField: 'gameCenterSequences',
    authError: 'game_center_auth_failed', authenticate,
    validateIdentity: gameCenter.validIdentity, getProofId: gameCenter.proofId, clock: () => now,
    getStore: () => ({
      async getWithMetadata(key) { return entries.get(key) || null; },
      async setJSON(key, data, options) {
        if (options.onlyIfNew ? entries.has(key) : entries.get(key)?.etag !== options.onlyIfMatch)
          return { modified: false };
        entries.set(key, { data, etag: String(++writes) });
        return { modified: true };
      }
    })
  });
  const submit = payload => handler(new Request('https://projectsvr.net/.netlify/functions/submit-score-game-center',
    { method: 'POST', body: JSON.stringify(payload) }));
  return { entries, submit };
}

test('Game Center alias is public and a renamed account keeps its verified score', async () => {
  const { entries, submit } = setup();
  assert.equal((await submit(signedPayload())).status, 200);
  assert.equal((await submit(signedPayload({ sequence: 2, displayName: 'Nouveau Pseudo' }))).status, 200);
  assert.equal(entries.size, 1);
  const [[key, item]] = entries;
  assert.match(key, /^player:gamecenter:[a-f0-9]{64}$/);
  assert.equal(item.data.displayName, 'Nouveau Pseudo');
  assert.equal(item.data.robotsDestroyedTotal, 24);
  assert.equal(item.data.teamPlayerId, undefined);
});

test('Game Center score is idempotent and proof cannot be reused for a new score', async () => {
  const { entries, submit } = setup();
  const payload = signedPayload();
  assert.equal((await submit(payload)).status, 200);
  assert.equal((await submit(payload)).status, 200);
  assert.equal((await submit({ ...payload, sequence: 2 })).status, 401);
  assert.equal([...entries.values()][0].data.robotsDestroyedTotal, 12);
});

test('different app, tampered account, old proof and external certificate host cannot write scores', async () => {
  const { entries, submit } = setup();
  const otherApp = signedPayload({}, 'com.example.other');
  const wrongPlayer = { ...signedPayload(), teamPlayerId: 'T:Somebody-else' };
  const expired = signedPayload({ timestamp: String(now.getTime() - 601_000) });
  const untrustedURL = signedPayload({ publicKeyUrl: 'https://static.gc.apple.com.evil.invalid/public-key/not-apple.cer' });
  for (const item of [otherApp, wrongPlayer, expired])
    assert.equal((await submit(item)).status, 401);
  assert.equal((await submit(untrustedURL)).status, 400);
  assert.equal(entries.size, 0);
});
