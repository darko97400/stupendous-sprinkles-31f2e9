import { getStore } from '@netlify/blobs-steam-scores';
import score from '../../voice-service/steam-score.cjs';
import steamAuth from '../../voice-service/steam-auth.cjs';

export const config = { path: '/.netlify/functions/submit-score-steam',
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] } };

export default score.createSteamScoreHandler({
  authenticate: steamAuth.createSteamAuthenticate({
    publisherKey: process.env.PS_VOICE_STEAM_PUBLISHER_KEY,
    audience: score.STEAM_SCORE_AUDIENCE
  }),
  getStore: () => {
    const siteID = process.env.NETLIFY_BLOBS_SITE_ID || process.env.NETLIFY_SITE_ID;
    const token = process.env.NETLIFY_BLOBS_TOKEN || process.env.NETLIFY_AUTH_TOKEN;
    return getStore({ name: 'project-s-leaderboard', consistency: 'strong',
      ...(siteID && token ? { siteID, token } : {}) });
  }
});
