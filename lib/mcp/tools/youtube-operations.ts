import { registerTool } from '../registry';
import { channelOperations } from '../../youtube/production';
import { replaceVideoSchedule, reserveVideoSlot } from '../../youtube/service';

const binding = {
  connectionId: { type: 'string', minLength: 8, maxLength: 40 },
  expectedChannelId: { type: 'string', pattern: '^UC[A-Za-z0-9_-]{22}$' },
};
const id = { type: 'string', pattern: '^[a-zA-Z0-9_-]{11}$' };
const time = { type: 'string', format: 'date-time' };
const intent = { type: 'boolean', const: true };
const write = { effect: 'youtube', readOnly: false, idempotent: true, openWorld: true } as const;

registerTool({
  name: 'youtube_channel_operations_get',
  description: 'Inspect upcoming bookings, collisions, processing warnings and active or failed owner uploads. A daily local-time grid checks 48 hours for empty slots. An override applies only to this read. Never retries, publishes or changes a booking.',
  effect: 'youtube', readOnly: true, idempotent: true, openWorld: true,
  inputSchema: {
    type: 'object', additionalProperties: false, required: Object.keys(binding),
    properties: { ...binding, grid: {
      type: 'object', required: ['timeZone', 'times'], additionalProperties: false,
      properties: { timeZone: { type: 'string', description: 'IANA time zone.' },
        times: { type: 'array', minItems: 1, maxItems: 48, uniqueItems: true,
          items: { type: 'string', description: '24-hour HH:mm wall time.' } } },
    } },
  },
  handler: (ctx, args) => channelOperations(ctx.accountId, args),
});

registerTool({
  ...write, name: 'youtube_video_reserve_slot',
  description: 'Book a processed private video in a vacant future slot or move its exact existing booking. Pass expectedPublishAt null for an unscheduled private copy. For a move pass the exact current timestamp. Requires publicationIntent true and timestamps with offsets. Verifies the result.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    required: [...Object.keys(binding), 'videoId', 'expectedPublishAt', 'publishAt', 'publicationIntent'],
    properties: { ...binding, videoId: id, expectedPublishAt: { anyOf: [time, { type: 'null' }] }, publishAt: time, publicationIntent: intent },
  },
  handler: (ctx, args) => reserveVideoSlot(ctx.accountId, args),
});

registerTool({
  ...write, name: 'youtube_video_replace_schedule',
  description: 'Transfer one approved future booking between two processed private videos on the same channel. Requires both explicit intents, exact IDs and the original timestamp with offset. Cancels privately first and verifies both videos and vacancy. If interrupted, inspect both IDs and the full inventory before recovery.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    required: [...Object.keys(binding), 'originalVideoId', 'replacementVideoId', 'expectedPublishAt', 'cancellationIntent', 'publicationIntent'],
    properties: { ...binding, originalVideoId: id, replacementVideoId: id, expectedPublishAt: time,
      cancellationIntent: intent, publicationIntent: intent },
  },
  handler: (ctx, args) => replaceVideoSchedule(ctx.accountId, args),
});
