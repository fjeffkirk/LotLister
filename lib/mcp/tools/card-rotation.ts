import { registerTool } from '../registry';
import { MAX_ROTATION_CARDS, rotateCardPhotos } from '../../card-rotation';
import { photoRotationInput } from '../../photo-rotation-input';

registerTool({
  name: 'cards_photos_rotate',
  description: 'Correct sideways or upside-down photos on unpublished drafts. Visually check the player and text on each side. Send only photos needing a change. Degrees are clockwise relative to the current display. Keep landscape designs horizontal. Originals are retained. Updates listing files and thumbnails without changing order, invalidates old previews and returns cards to review. Check every result and re-read the photos. Never approves or lists.',
  effect: 'draft',
  idempotent: true,
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['lotId', 'edits'],
    properties: {
      lotId: { type: 'string' },
      edits: { type: 'array', minItems: 1, maxItems: MAX_ROTATION_CARDS, items: {
        type: 'object', additionalProperties: false, required: ['cardId', 'expectedVersion', 'photos'],
        properties: {
          cardId: { type: 'string' },
          expectedVersion: { type: 'string', description: 'Latest version from lots_get or cards_images_batch_get.' },
          photos: { type: 'array', minItems: 1, maxItems: 12, items: {
            type: 'object', additionalProperties: false, required: ['photoId', 'degrees'],
            properties: {
              photoId: { type: 'string', description: 'Photo ID on this card.' },
              degrees: { type: 'integer', enum: [90, 180, 270], description: '90 clockwise, 180 upside down, 270 counterclockwise.' },
            },
          } },
        },
      } },
    },
  },
  async handler(ctx, args) {
    const { lotId, edits } = photoRotationInput.parse(args);
    return { lotId, ...await rotateCardPhotos(ctx.accountId, lotId, edits), published: false };
  },
});
