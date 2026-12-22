import { PUBLIC_MEDIA_SERVER } from './publicPlatforms.js';

// Connectors shipped with Melo. A live tool declares its own capability and
// whether it discovers sources; a bare tool ID in a plan, a receipt or on a
// phone carries no declaration, so what these connectors do is stated here.
const SHIPPED = Object.freeze({
  'melo-xiaohongshu': { account: true, tools: ['search_feeds', 'get_feed_detail'] },
  'melo-douyin': { account: true, tools: ['search_videos', 'get_video_detail', 'get_video_comments'] },
  [PUBLIC_MEDIA_SERVER]: { account: false, tools: ['search_posts', 'read_post'] },
});
export const POST_READER_TOOLS = Object.freeze(Object.entries(SHIPPED).flatMap(([server, { tools }]) => tools.map(tool => 'mcp:' + server + ':' + tool)));

/** `network`: goes online. `account`: works through a signed-in account. `discovery`: looks for sources. Null for any other tool. */
export function connectorTraits(id) {
  const [kind, server, ...rest] = String(id || '').split(':');
  if (kind !== 'mcp' || !rest.length || !Object.hasOwn(SHIPPED, server)) return null;
  return { network: true, account: SHIPPED[server].account, discovery: rest.join(':').startsWith('search_') };
}
export const shippedConnector = server => Object.hasOwn(SHIPPED, String(server));
