import type { McpScope } from './oauth';

export type McpEffect = 'read' | 'draft' | 'price' | 'youtube' | 'tiktok' | 'listing';

export interface McpContext {
  accountId: string;
  scopes: McpScope[];
  /** Public origin of this server, for links a tool hands back. */
  origin?: string;
}

export interface LotlisterTool {
  name: string;
  description: string;
  /** read tools need lotlister.read. draft tools need lotlister.drafts. price tools need lotlister.prices. youtube tools need lotlister.youtube. tiktok tools need lotlister.tiktok. listing tools need lotlister.listings. */
  effect: McpEffect;
  readOnly?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
  destructive?: boolean;
  inputSchema: Record<string, unknown>;
  /** Sent as the tool descriptor's _meta, for example the MCP Apps widget URI. */
  meta?: Record<string, unknown>;
  /** Return McpToolResult to send content blocks yourself. Anything else is sent as JSON text. */
  handler: (ctx: McpContext, args: Record<string, unknown>) => Promise<unknown>;
}

const tools: LotlisterTool[] = [];

const DESTRUCTIVE_NAME = /delete|destroy|remove|drop/i;
const PUBLISH_NAME = /publish|activate|unlist/i;

/**
 * Register a tool on the single /mcp endpoint.
 * Add a new integration by calling this from lib/mcp/tools and importing that file
 * from lib/mcp/tools/index.ts. Do not add a second MCP URL.
 * General deletes, ending listings, and Etsy publishing stay blocked except the narrow approved card-ending tool. New eBay listings come only from
 * ebay_listing_create, which needs lotlister.listings and a verified, seller-approved preview.
 * YouTube publishing is allowed; its destructive cleanup tools additionally need explicit channel activation.
 */
export function registerTool(tool: LotlisterTool): void {
  if (!['read', 'draft', 'price', 'youtube', 'tiktok', 'listing'].includes(tool.effect)) {
    throw new Error(`Tool ${tool.name} uses an effect this server does not allow`);
  }
  const cleanupEnabled = tool.name === 'youtube_video_delete'
    ? Boolean(process.env.YOUTUBE_CLEANUP_CHANNEL_IDS?.trim())
    : tool.name === 'youtube_media_delete_failed'
      && Boolean(process.env.YOUTUBE_MEDIA_CLEANUP_CHANNEL_IDS?.trim());
  const approvedYoutubeCleanup = cleanupEnabled && tool.effect === 'youtube'
    && tool.destructive === true && tool.readOnly === false;
  const approvedCardEnding = tool.name === 'ebay_listing_end_apply' && tool.effect === 'listing'
    && tool.destructive === true && tool.readOnly === false;
  const isEndAction = /(?:^|_)end(?:_|$)/i.test(tool.name) && tool.readOnly !== true && tool.effect !== 'read';
  if (((DESTRUCTIVE_NAME.test(tool.name) || isEndAction || tool.destructive === true) && !approvedYoutubeCleanup && !approvedCardEnding) || (PUBLISH_NAME.test(tool.name) && !tool.name.startsWith('youtube_'))) {
    throw new Error(`Tool ${tool.name} is not available. Publishing and destructive actions are not registered.`);
  }
  if (tools.some((existing) => existing.name === tool.name)) {
    throw new Error(`Tool ${tool.name} is already registered`);
  }
  tools.push(tool);
}

export function listTools(scopes: readonly string[]): LotlisterTool[] {
  return tools.filter((tool) => scopes.includes(scopeFor(tool.effect)));
}

export function findTool(name: string): LotlisterTool | undefined {
  return tools.find((tool) => tool.name === name);
}

export function scopeFor(effect: McpEffect): McpScope {
  if (effect === 'draft') return 'lotlister.drafts';
  if (effect === 'price') return 'lotlister.prices';
  if (effect === 'youtube') return 'lotlister.youtube';
  if (effect === 'tiktok') return 'lotlister.tiktok';
  if (effect === 'listing') return 'lotlister.listings';
  return 'lotlister.read';
}
