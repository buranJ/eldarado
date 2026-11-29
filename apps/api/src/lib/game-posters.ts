import { fileURLToPath } from 'node:url';

/** Original illustrations used only when a source listing has no account screenshots. */
const POSTER_GAME_IDS = new Set([
  'zenless-zone-zero',
  'world-of-warships',
  'wow-mists-of-pandaria-classic',
  'world-of-warcraft',
  'world-of-tanks',
  'whiteout-survival',
  'warframe',
  'wardogs',
  '8-ball-pool',
  'aniimo',
  'apex-legends',
  'black-desert-online',
]);

/** Neutral illustration for categories where FunPay listings commonly omit photos. */
const GENERIC_POSTER_GAME_IDS = new Set([
  'uma-musume-pretty-derby', 'throne-and-liberty', 'the-finals',
  'summoners-war-sky-arena', 'steam', 'star-citizen', 'seven-knights-rebirth',
  'sea-of-thieves', 'rocket-league', 'rise-of-kingdoms', 'playstation',
  'pubg-pc', 'path-of-exile-2', 'overwatch-2', 'mortal-kombat-mobile',
  'minecraft', 'lords-mobile',
]);

export const hasGamePoster = (gameId: string): boolean =>
  POSTER_GAME_IDS.has(gameId) || GENERIC_POSTER_GAME_IDS.has(gameId);

export const gamePosterPath = (gameId: string): string | null =>
  hasGamePoster(gameId)
    ? fileURLToPath(new URL(
      `../../assets/posters/${POSTER_GAME_IDS.has(gameId) ? gameId : 'generic-account-cover'}.jpg`,
      import.meta.url,
    ))
    : null;

export const gamePosterUrl = (gameId: string): string | null =>
  hasGamePoster(gameId) ? `/api/game-posters/${encodeURIComponent(gameId)}` : null;
