import { registerTool } from '../registry';
import { binding, liveInput, liveRead, trackingHealth } from '../../youtube/live';

export const commonProps = { connectionId: { type: 'string' }, expectedChannelId: { type: 'string' } };
export const commonRequired = ['connectionId', 'expectedChannelId'];
export const readOnlyYoutube = { effect: 'youtube', readOnly: true, idempotent: true, openWorld: false } as const;
registerTool({
  ...readOnlyYoutube,
  name: 'youtube_realtime_get',
  description:
    'Read timestamped public counter observations and changes from the selected owned channel. Use one ID for a timeline, recent for 72h releases or catalog with offset. These are not Studio Realtime estimates. Missing changes are unknown.',
  inputSchema: {
    type: 'object',
    properties: {
      ...commonProps,
      window: { type: 'string', enum: ['15m', '60m', '24h', '48h'] },
      videoIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50, uniqueItems: true },
      mode: { type: 'string', enum: ['recent', 'catalog'] },
      offset: { type: 'integer', minimum: 0 },
    },
    required: commonRequired,
    additionalProperties: false,
  },
  handler: async (ctx, args) => liveRead(ctx.accountId, liveInput.parse(args)),
});
registerTool({
  ...readOnlyYoutube,
  name: 'youtube_analytics_health_get',
  description:
    'Inspect the selected YouTube channel collector heartbeat, status, stored coverage, errors and collector request counts for this project.',
  inputSchema: { type: 'object', properties: commonProps, required: commonRequired, additionalProperties: false },
  handler: async (ctx, args) => trackingHealth(ctx.accountId, binding.parse(args)),
});

import { compare, compareInput } from '../../youtube/comparison';
import { studioRead, studioInput } from '../../youtube/studio';
registerTool({
  ...readOnlyYoutube,
  name: 'youtube_short_comparison_get',
  description:
    'Compare one verified Short at the same public age with up to ten matching previous Shorts. Reports unavailable checkpoints, format confidence, exposure evidence and delayed retention separately.',
  inputSchema: {
    type: 'object',
    properties: { ...commonProps, videoId: { type: 'string' } },
    required: [...commonRequired, 'videoId'],
    additionalProperties: false,
  },
  handler: async (ctx, args) => compare(ctx.accountId, compareInput.parse(args)),
});
registerTool({
  ...readOnlyYoutube,
  name: 'youtube_studio_metrics_get',
  description:
    'Read up to 50 verified owner imports. Optional window is lifetime, first24h, last60m, last48h or YYYY-MM-DD/YYYY-MM-DD. Studio Realtime is available only from timestamped owner snapshots.',
  inputSchema: {
    type: 'object',
    properties: {
      ...commonProps,
      videoId: { type: 'string' },
      scope: { type: 'string', enum: ['all', 'channel'] },
      window: { type: 'string' },
      offset: { type: 'integer', minimum: 0 },
    },
    required: commonRequired,
    additionalProperties: false,
  },
  handler: async (ctx, args) => studioRead(ctx.accountId, studioInput.parse(args)),
});
