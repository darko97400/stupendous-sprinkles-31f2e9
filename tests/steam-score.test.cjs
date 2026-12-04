const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSteamScoreHandler, STEAM_SCORE_AUDIENCE } = require('../voice-service/steam-score.cjs');
const { createSteamAuthenticate, AUDIENCE } = require('../voice-service/steam-auth.cjs');

const userId = '76561198000000001';
const secondUser = '76561198000000002';
const clientId = 'f'.repeat(32);
const secondClient = 'e'.repeat(32);
const ticket = 'ab'.repeat(32);
const steamKey = 'player:steam:' + userId;
const questKey = 'player:123456789';
const questEntry = { displayName: 'QuestPlayer', robotsDestroyedTotal: 15 };

function fixture() {
  let time = new Date('2026-12-02T00:00:00Z');
  const blobs = new Map([[questKey, { data: questEntry, etag: 'quest' }]]);
  let writes = 0;
  const store = {
    async getWithMetadata(key) {
      return structuredClone(blobs.get(key) || null);
    },
    async setJSON(key, value, conditions) {
      const existing = blobs.get(key);
      if (conditions.onlyIfNew ? existing : existing?.etag !== conditions.onlyIfMatch) return { modified: false };
      blobs.set(key, { data: structuredClone(value), etag: String(++writes) });
      return { modified: true };
    }
  };
  const handler = createSteamScoreHandler({
    authenticate: async (id, proof) => [userId, secondUser].includes(id) && proof === ticket,
    getStore: () => store,
    clock: () => time
  });
  const submit = (overrides = {}) => handler(new Request('https://example.invalid', {
    method: 'POST',
    body: JSON.stringify({ userId, clientId, ticket, sequence: 1, score: 23, displayName: 'Éloïse 東京', ...overrides })
  }));
  return {
    blobs, submit, handler,
    setTime(value) { time = new Date(value); }
  };
}

test('Steam score keeps the visible Steam name and leaves the Quest entry intact', async () => {
  const app = fixture();
  const response = await app.submit();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const score = app.blobs.get(steamKey).data;
  assert.equal(score.displayName, 'Éloïse 東京');
  assert.equal(score.platform, 'steam');
  assert.equal(score.robotsDestroyedTotal, 23);
  assert.equal(score.robotsDestroyedMonth, 23);
  assert.equal(score.bestRun, 23);
  assert.equal(score.runsCount, 1);
  assert.deepEqual(app.blobs.get(questKey).data, questEntry);
});

test('retries are idempotent, concurrent devices keep both scores, and account IDs stay separate', async () => {
  const app = fixture();
  const outcomes = await Promise.all([app.submit(), app.submit(), app.submit({ clientId: secondClient, score: 17 })]);
  assert.deepEqual(outcomes.map(outcome => outcome.status), [200, 200, 200]);
  assert.equal(app.blobs.get(steamKey).data.robotsDestroyedTotal, 40);
  assert.equal(app.blobs.get(steamKey).data.runsCount, 2);
  assert.equal((await app.submit({ userId: secondUser })).status, 200);
  assert.equal(app.blobs.get('player:steam:' + secondUser).data.robotsDestroyedTotal, 23);
});

test('unverified identities and malformed scores do not reach the store', async () => {
  const app = fixture();
  assert.equal((await app.submit({ ticket: 'cd'.repeat(32) })).status, 401);
  assert.equal((await app.submit({ score: 5001 })).status, 400);
  assert.equal((await app.submit({ userId: 'not-a-steam-id' })).status, 400);
  assert.equal(app.blobs.size, 1);
});

test('month rollover and install ordering preserve global totals', async () => {
  const app = fixture();
  assert.equal((await app.submit({ sequence: 7 })).status, 200);
  assert.equal((await app.submit({ sequence: 9 })).status, 409);
  app.setTime('2027-01-02T12:00:00Z');
  assert.equal((await app.submit({ sequence: 8, score: 3 })).status, 200);
  const score = app.blobs.get(steamKey).data;
  assert.equal(score.robotsDestroyedTotal, 26);
  assert.equal(score.robotsDestroyedMonth, 3);
  assert.equal(score.runsCountMonth, 1);
  assert.equal(score.bestRunMonth, 3);
  assert.equal(score.bestRun, 23);
});

test('leaderboard name strips text markup outside the protected display', async () => {
  const app = fixture();
  await app.submit({ displayName: '<b>東京|\u0000' });
  assert.equal(app.blobs.get(steamKey).data.displayName, 'b東京');
});

test('Steam score tickets have a dedicated audience and voice continues to use its original audience', async () => {
  const audiences = [];
  const fetchImpl = async url => {
    if (url.pathname.includes('AuthenticateUserTicket')) {
      audiences.push(url.searchParams.get('identity'));
      return Response.json({ response: { params: { result: 'OK', steamid: userId } } });
    }
    return Response.json({ appownership: { ownsapp: true } });
  };
  assert.equal(await createSteamAuthenticate({ publisherKey: 'mock', fetchImpl, audience: STEAM_SCORE_AUDIENCE })(userId, ticket), true);
  assert.equal(await createSteamAuthenticate({ publisherKey: 'mock', fetchImpl })(userId, ticket), true);
  assert.deepEqual(audiences, [STEAM_SCORE_AUDIENCE, AUDIENCE]);
});


test('only acknowledges a write after reading back its persisted receipt', async () => {
  const handler = createSteamScoreHandler({
    authenticate: async () => true,
    getStore: () => ({
      getWithMetadata: async () => null,
      setJSON: async () => ({ modified: true })
    })
  });
  const response = await handler(new Request('https://example.invalid', {
    method: 'POST',
    body: JSON.stringify({ userId, ticket, clientId, sequence: 1, score: 23 })
  }));
  assert.equal(response.status, 503);
});

test('the Netlify Blobs SDK sends atomic create and update preconditions', async () => {
  const { getStore } = await import('@netlify/blobs-steam-scores');
  const writes = [];
  const store = getStore({
    name: 'project-s-leaderboard',
    siteID: 'local-test',
    token: 'local-test',
    edgeURL: 'https://example.invalid',
    uncachedEdgeURL: 'https://example.invalid',
    consistency: 'strong',
    fetch: async (_url, options) => {
      const headers = new Headers(options.headers);
      writes.push([headers.get('if-none-match'), headers.get('if-match')]);
      return writes.length === 2
        ? new Response(null, { status: 412 })
        : new Response(null, { status: 200, headers: { etag: 'blob-etag' } });
    }
  });
  assert.deepEqual(await store.setJSON(steamKey, { score: 23 }, { onlyIfNew: true }), {
    modified: true, etag: 'blob-etag'
  });
  assert.deepEqual(await store.setJSON(steamKey, { score: 29 }, { onlyIfMatch: 'blob-etag' }), {
    modified: false
  });
  assert.deepEqual(writes, [['*', null], [null, 'blob-etag']]);
});

