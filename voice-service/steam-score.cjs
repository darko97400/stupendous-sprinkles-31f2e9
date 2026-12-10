const { createRankedScoreHandler } = require('./ranked-score.cjs');

const STEAM_SCORE_AUDIENCE = 'project-s-score-v1';

function createSteamScoreHandler({ authenticate, getStore, clock }) {
  return createRankedScoreHandler({
    getStore,
    clock,
    platform: 'steam',
    sequenceField: 'steamSequences',
    authError: 'steam_auth_failed',
    validateIdentity: ({ userId, ticket }) => typeof userId === 'string' && /^\d{17}$/.test(userId) &&
      typeof ticket === 'string' && /^(?:[a-f0-9]{2}){16,2560}$/i.test(ticket),
    authenticate: async ({ userId, ticket }) => await authenticate(userId, ticket) ? userId : null
  });
}

module.exports = { createSteamScoreHandler, STEAM_SCORE_AUDIENCE };
