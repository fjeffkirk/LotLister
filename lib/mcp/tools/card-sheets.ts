import sharp from 'sharp';
import { z } from 'zod';
import { cardVersion } from '../../card-drafts';
import { withPhotoSlot } from '../../card-photo-queue';
import { orderCardPhotos, photoSource, type OrderedPhoto, type StoredPhoto } from '../../card-photos';
import { loadRemoteImage } from '../../etsy-drafts';
import prisma from '../../prisma';
import { resolveImagePath } from '../../storage';
import { registerTool } from '../registry';
import { McpToolResult, type McpContentBlock } from '../results';

const MAX_CARDS = 12;
// Limit the working canvas separately from how many cards a call returns.
const TILES_PER_SHEET = 8;
const MAX_PHOTO_IDS = 24;
const MAX_OFFSET = 2_147_483_647;
const SIDES = ['front', 'back'] as const;
const input = z.object({
  lotId: z.string().uuid(),
  offset: z.number().int().min(0).max(MAX_OFFSET).default(0),
  limit: z.number().int().min(1).max(MAX_CARDS).default(MAX_CARDS),
  side: z.enum(['all', ...SIDES]).default('all'),
}).strict();

type Side = typeof SIDES[number];
type SheetPhoto = OrderedPhoto & {
  status: 'omitted' | 'ok' | 'unreadable';
  orientation?: 'portrait' | 'landscape' | 'square';
};
type SheetCard = {
  row: number;
  images: StoredPhoto[];
  photos: SheetPhoto[];
  flags: string[];
};

const WIDTH = 400;
const HEIGHT = 520;
const LABEL = 40;
const GAP = 8;

// Scale from the original, not the 200px grid thumbnail. Honor EXIF exactly
// as cards_images_get does. A landscape card may already be upright.
async function tile(originalPath: string, lotId: string) {
  const source = photoSource(originalPath, lotId);
  if (!source) throw new Error('Invalid photo source');
  const file = source.kind === 'local' ? resolveImagePath(source.path) : (await loadRemoteImage(source.url)).bytes;
  return sharp(file, { limitInputPixels: 48_000_000 })
    .rotate()
    .resize(WIDTH, HEIGHT, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
}

// At most eight reduced RGB tiles per sheet. Decode only one original at
// a time, and keep missing sides in position so later pairs cannot shift.
async function renderSheet(lotId: string, cards: SheetCard[], sides: readonly Side[]) {
  const columns = Math.min(cards.length, sides.length === 2 ? 2 : 4);
  const width = columns * sides.length * (WIDTH + GAP) + GAP;
  const height = Math.ceil(cards.length / columns) * (HEIGHT + LABEL + GAP) + GAP;
  const overlays: sharp.OverlayOptions[] = [];
  const labels: string[] = [];
  for (const [index, card] of cards.entries()) {
    const top = GAP + Math.floor(index / columns) * (HEIGHT + LABEL + GAP);
    for (const [slot, side] of sides.entries()) {
      const left = GAP + ((index % columns) * sides.length + slot) * (WIDTH + GAP);
      const photo = card.photos.find((item) => item.side === side);
      const image = card.images.find((item) => item.id === photo?.photoId);
      const name = side === 'front' ? 'Front' : 'Back';
      // SVG contains only numeric coordinates, row numbers and fixed labels.
      labels.push(`<rect x="${left}" y="${top}" width="${WIDTH}" height="${LABEL + HEIGHT}" fill="#15202d"/>`,
        `<text x="${left + 14}" y="${top + 29}" fill="#fff">Row ${card.row}   ${name}</text>`);
      if (photo && image) {
        try {
          const { data, info } = await tile(image.originalPath, lotId);
          const { width, height, channels } = info;
          overlays.push({
            input: data, raw: { width, height, channels },
            left: left + Math.floor((WIDTH - width) / 2),
            top: top + LABEL + Math.floor((HEIGHT - height) / 2),
          });
          photo.status = 'ok';
          photo.orientation = width === height ? 'square' : width > height ? 'landscape' : 'portrait';
          continue;
        } catch {
          photo.status = 'unreadable';
          card.flags.push(`${name} photo could not be read.`);
        }
      }
      labels.push(`<text x="${left + WIDTH / 2}" y="${top + LABEL + HEIGHT / 2}" text-anchor="middle" fill="#ffdc93">${photo ? 'Unreadable' : 'Missing'} ${side}</text>`);
    }
  }
  const background = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#ccd4dd"/>
    <g font-family="sans-serif" font-size="25" font-weight="bold">${labels.join('')}</g></svg>`);
  return sharp(background).composite(overlays).jpeg({ quality: 84 }).toBuffer();
}

registerTool({
  name: 'cards_images_batch_get',
  description: 'Review up to 12 consecutive lot rows as private inline JPEG contact sheets in lots_get order. Front and back appear together with row labels, side flags, ordered photo IDs and card versions. Continue with nextOffset. Check the direction of printed text, not the aspect ratio, before suggesting rotation. Use cards_images_get for details, extra photos or ambiguous sides. Read only.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot ID from lots_list.' },
      offset: { type: 'integer', minimum: 0, maximum: MAX_OFFSET, description: 'Rows to skip, starting at 0.' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_CARDS, description: 'Number of cards. Defaults to 12.' },
      side: { type: 'string', enum: ['all', ...SIDES], description: 'All shows front and back (default).' },
    },
    required: ['lotId'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const { lotId, offset, limit, side } = input.parse(args);
    const lot = await prisma.lot.findFirst({
      where: { id: lotId, userEmail: ctx.accountId },
      select: {
        _count: { select: { cardItems: true } },
        cardItems: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          skip: offset, take: limit,
          select: {
            id: true, title: true, updatedAt: true,
            _count: { select: { images: true } },
            images: {
              orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
              take: MAX_PHOTO_IDS,
              select: { id: true, originalPath: true, sortOrder: true },
            },
          },
        },
      },
    });
    if (!lot) throw new Error('Lot not found');

    const sides = side === 'all' ? SIDES : [side];
    const perSheet = TILES_PER_SHEET / sides.length;
    const cards = lot.cardItems.map((card, index) => {
      const { photos, flags } = orderCardPhotos(card.images);
      if (card._count.images > photos.length) flags.push('Photo IDs truncated. Use cards_images_get for all photos.');
      return {
        row: offset + index + 1, cardId: card.id, title: card.title, version: cardVersion(card),
        sheet: Math.floor(index / perSheet) + 1,
        photoCount: card._count.images, photoIds: photos.map((photo) => photo.photoId),
        photos: photos.map((photo): SheetPhoto => ({ ...photo, status: 'omitted' })),
        flags, images: card.images,
      };
    });
    const content: McpContentBlock[] = [];
    for (let index = 0; index < cards.length; index += perSheet) {
      const group = cards.slice(index, index + perSheet);
      const jpeg = await withPhotoSlot(() => renderSheet(lotId, group, sides));
      content.push({ type: 'text', text: `Sheet ${group[0].sheet}, rows ${group[0].row}–${group[group.length - 1].row}` });
      content.push({ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') });
    }
    const totalCards = lot._count.cardItems;
    const hasMore = cards.length > 0 && offset + cards.length < totalCards;
    const summary = {
      lotId, totalCards, offset, limit, side, hasMore, nextOffset: hasMore ? offset + cards.length : null,
      cards: cards.map(({ images, ...row }) => row),
    };
    content.unshift({ type: 'text', text: JSON.stringify(summary) });
    return new McpToolResult({ content, structuredContent: summary });
  },
});
