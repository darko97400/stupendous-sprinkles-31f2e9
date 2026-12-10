import { getStore } from '@netlify/blobs-steam-scores';
import score from '../../voice-service/ranked-score.cjs';
import gameCenter from '../../voice-service/game-center-score.cjs';

export const config = {
  path: '/.netlify/functions/submit-score-game-center',
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] }
};

export default score.createRankedScoreHandler({
  platform: 'gamecenter',
  sequenceField: 'gameCenterSequences',
  authError: 'game_center_auth_failed',
  authenticate: gameCenter.createGameCenterAuthenticate(),
  validateIdentity: gameCenter.validIdentity,
  getProofId: gameCenter.proofId,
  getStore: () => {
    const siteID = process.env.NETLIFY_BLOBS_SITE_ID || process.env.NETLIFY_SITE_ID;
    const token = process.env.NETLIFY_BLOBS_TOKEN || process.env.NETLIFY_AUTH_TOKEN;
    return getStore({ name: 'project-s-leaderboard', consistency: 'strong',
      ...(siteID && token ? { siteID, token } : {}) });
  }
});
