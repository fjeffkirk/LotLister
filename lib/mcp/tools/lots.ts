import { z } from 'zod';
import prisma from '../../prisma';
import { cardNeedsReview, isCardComplete, missingFieldLabels } from '../../card-completeness';
import { cardVersion, DRAFT_FIELDS, draftFieldValues, MAX_DRAFT_BATCH } from '../../card-drafts';
import { applyDraftUpdates } from '../../card-drafts-server';
import { createPhotoToken, orderCardPhotos, PHOTO_EDGE, type PhotoDetail } from '../../card-photos';
import { renderCardPhoto } from '../../card-photos-server';
import { getSessionSecret } from '../../session';
import { registerTool } from '../registry';
import { McpToolResult, type McpContentBlock } from '../results';
import { CARD_PHOTOS_META_KEY, CARD_PHOTOS_WIDGET_URI } from '../widgets/card-photos';

const lotIdSchema = z.object({ lotId: z.string().uuid() });

function isListed(card: { ebayItemId: string | null; etsyListingId: string | null; status: string }): boolean {
  return Boolean(card.ebayItemId || card.etsyListingId || card.status === 'Exported');
}

registerTool({
  name: 'lots_list',
  description: 'List this account’s lots, with how many cards are ready, waiting for the seller’s review, listed on eBay, and listed on Etsy. Read only.',
  effect: 'read',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async handler(ctx) {
    const lots = await prisma.lot.findMany({
      where: { userEmail: ctx.accountId },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      include: {
        cardItems: { include: { images: { take: 1 } } },
      },
    });
    return lots.map((lot) => {
      const cards = lot.cardItems;
      return {
        id: lot.id,
        name: lot.name,
        completed: lot.completed,
        updatedAt: lot.updatedAt.toISOString(),
        cards: cards.length,
        ready: cards.filter((card) => !card.ebayItemId && isCardComplete(card)).length,
        awaitingReview: cards.filter((card) => cardNeedsReview(card) && !isListed(card)).length,
        listedOnEbay: cards.filter((card) => card.ebayItemId).length,
        listedOnEtsy: cards.filter((card) => card.etsyListingId).length,
      };
    });
  },
});

registerTool({
  name: 'lots_get',
  description: 'Read one lot and its cards in row order. Each card has cardId, row, version (pass it back as expectedVersion to cards_drafts_update), editable draft fields, ordered photoIds with front/back sides, photo flags, what is still missing, whether it waits for the seller’s review, and whether it is already listed. Listed cards cannot be edited. Does not change anything.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot id from lots_list' },
      offset: { type: 'integer', minimum: 0, description: 'Rows to skip. Defaults to 0.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Rows to return. Defaults to 100.' },
    },
    required: ['lotId'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const { lotId, offset, limit } = lotIdSchema.extend({
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).parse(args);
    const lot = await prisma.lot.findFirst({
      where: { id: lotId, userEmail: ctx.accountId },
      include: {
        _count: { select: { cardItems: true } },
        cardItems: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          skip: offset ?? 0,
          take: limit ?? 100,
          include: { images: { orderBy: { sortOrder: 'asc' } } },
        },
      },
    });
    if (!lot) throw new Error('Lot not found');
    const start = offset ?? 0;
    return {
      id: lot.id,
      name: lot.name,
      completed: lot.completed,
      totalCards: lot._count.cardItems,
      offset: start,
      hasMore: start + lot.cardItems.length < lot._count.cardItems,
      editableFields: DRAFT_FIELDS,
      cards: lot.cardItems.map((card, index) => {
        const { photos, flags } = orderCardPhotos(card.images);
        const listed = isListed(card);
        return {
          cardId: card.id,
          row: start + index + 1,
          sortOrder: card.sortOrder,
          version: cardVersion(card),
          editable: !listed,
          listed: { ebayItemId: card.ebayItemId, etsyListingId: card.etsyListingId },
          awaitingReview: cardNeedsReview(card) && !listed,
          ready: isCardComplete(card),
          missing: missingFieldLabels(card),
          category: card.category,
          fields: draftFieldValues(card),
          photoIds: photos.map((photo) => photo.photoId),
          photos,
          photoFlags: flags,
        };
      }),
    };
  },
});

const imagesSchema = z.object({
  lotId: z.string().uuid(),
  cardId: z.string().uuid(),
  side: z.enum(['all', 'front', 'back']).optional(),
  detail: z.enum(['standard', 'high']).optional(),
  delivery: z.enum(['inline', 'widget']).optional(),
});

registerTool({
  name: 'cards_images_get',
  description: `Get one card’s photos in the order LotLister recorded them: photo 1 is the front, photo 2 the back. Returns each photo as an MCP image (long edge up to ${PHOTO_EDGE.standard}px, or ${PHOTO_EDGE.high}px with detail "high" for small serial stamps and slab labels), plus flags for missing or uncertain sides. Call it for one card at a time. If you cannot see the photos in this result, call it again with delivery "widget": the photos are then shared with you through the LotLister widget and you receive them on the next turn. Read only; photo links are private and expire in 10 minutes.`,
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot id from lots_list' },
      cardId: { type: 'string', description: 'cardId from lots_get' },
      side: { type: 'string', enum: ['all', 'front', 'back'], description: 'Defaults to all.' },
      detail: { type: 'string', enum: ['standard', 'high'], description: 'Use high to read a serial number, card number, or slab label that is too small.' },
      delivery: { type: 'string', enum: ['inline', 'widget'], description: 'inline (default) returns image content. widget shares the photos through the LotLister widget instead.' },
    },
    required: ['lotId', 'cardId'],
    additionalProperties: false,
  },
  meta: {
    ui: { resourceUri: CARD_PHOTOS_WIDGET_URI },
    'openai/outputTemplate': CARD_PHOTOS_WIDGET_URI,
    'openai/toolInvocation/invoking': 'Loading card photos…',
    'openai/toolInvocation/invoked': 'Card photos loaded',
  },
  async handler(ctx, args) {
    const input = imagesSchema.parse(args);
    const detail: PhotoDetail = input.detail ?? 'standard';
    const delivery = input.delivery ?? 'inline';
    const card = await prisma.cardItem.findFirst({
      where: { id: input.cardId, lotId: input.lotId, lot: { userEmail: ctx.accountId } },
      include: { images: true },
    });
    if (!card) throw new Error('Card not found in this lot');
    const ordered = await prisma.cardItem.findMany({
      where: { lotId: card.lotId },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    const row = ordered.findIndex((item) => item.id === card.id) + 1;
    const { photos, flags } = orderCardPhotos(card.images);
    const side = input.side ?? 'all';
    const wanted = photos.filter((photo) => side === 'all' || photo.side === side);
    if (side !== 'all' && wanted.length === 0) flags.push(`There is no ${side} photo for this card.`);

    const byId = new Map(card.images.map((image) => [image.id, image]));
    const secret = getSessionSecret();
    const content: McpContentBlock[] = [];
    const described: Record<string, unknown>[] = [];
    const links: Record<string, unknown>[] = [];
    const label = (photo: { side: string; order: number }) =>
      photo.side === 'extra' ? `Photo ${photo.order} (side not recorded)` : `${photo.side === 'front' ? 'Front' : 'Back'} (photo ${photo.order} of ${photos.length})`;

    const images: McpContentBlock[] = [];
    for (const photo of wanted) {
      const image = byId.get(photo.photoId)!;
      try {
        const rendered = await renderCardPhoto(image, card.lotId, detail);
        described.push({ ...photo, status: 'ok', width: rendered.width, height: rendered.height });
        if (delivery === 'inline') {
          images.push({ type: 'text', text: `${label(photo)}, photoId ${photo.photoId}` });
          images.push({ type: 'image', data: rendered.jpeg.toString('base64'), mimeType: 'image/jpeg' });
        }
        if (secret && ctx.origin) {
          const { token, expiresAt } = createPhotoToken({ photoId: photo.photoId, accountId: ctx.accountId, detail }, secret);
          links.push({
            ...photo,
            label: label(photo),
            url: `${ctx.origin}/api/mcp/photos/${token}`,
            expiresAt: new Date(expiresAt * 1000).toISOString(),
            fileName: `card-${row}-${photo.side}-${photo.order}.jpg`,
          });
        }
      } catch {
        described.push({ ...photo, status: 'unreadable' });
        flags.push(`${label(photo)} could not be read, so it is treated as missing.`);
      }
    }

    const summary = {
      lotId: card.lotId,
      cardId: card.id,
      row,
      version: cardVersion(card),
      title: card.title,
      detail,
      delivery,
      photos: described,
      flags,
      note: 'Fill only what the photos show. Leave parallel, condition, and price out when you are not sure.',
    };
    content.push({ type: 'text', text: JSON.stringify(summary, null, 2) });
    content.push(...images);
    if (delivery === 'widget') {
      content.push({
        type: 'text',
        text: links.length
          ? 'The LotLister widget is sharing these photos with you. They arrive on the next turn; ask the seller to continue if you do not see them.'
          : 'No photo links could be created for the widget.',
      });
    }
    return new McpToolResult({
      content,
      structuredContent: summary,
      _meta: {
        [CARD_PHOTOS_META_KEY]: {
          key: `${card.id}:${detail}:${side}:${Date.now()}`,
          cardId: card.id,
          title: card.title || `Row ${row}`,
          delivery,
          flags,
          photos: links,
          modelContent: `LotLister photos for row ${row} (cardId ${card.id}): ${links.map((link) => link.label).join(', ')}. ${flags.join(' ')}`.trim(),
        },
      },
    });
  },
});

const draftPatchProperties = {
  title: { type: ['string', 'null'], maxLength: 80, description: 'Listing title, 80 characters at most.' },
  player: { type: ['string', 'null'], description: 'Player or character name.' },
  year: { type: ['integer', 'null'], description: 'Four-digit year printed on the card.' },
  brand: { type: ['string', 'null'] },
  set: { type: ['string', 'null'] },
  cardNumber: { type: ['string', 'null'] },
  team: { type: ['string', 'null'] },
  parallel: { type: ['string', 'null'], description: 'Subset or parallel. Leave it out unless the photos make it certain.' },
  variation: { type: ['string', 'null'] },
  attributes: { type: ['string', 'null'], description: 'For example RC, Auto, Patch, or a serial like 12/99.' },
  description: { type: ['string', 'null'] },
  graded: { type: 'boolean', description: 'true for a slabbed card.' },
  grader: { type: ['string', 'null'], description: 'For example PSA, BGS, SGC, CGC.' },
  grade: { type: ['string', 'null'], description: '1 to 10, halves allowed.' },
  certNumber: { type: ['string', 'null'] },
  condition: { type: ['string', 'null'], description: 'Raw cards: Near mint or better, Excellent, Very good, or Poor. null when you cannot judge it from the photos.' },
  suggestedPrice: { type: ['number', 'null'], description: 'USD. Leave it out unless you have a real basis for it.' },
};

const updatesSchema = z.object({
  lotId: z.string().uuid(),
  updates: z.array(z.object({
    cardId: z.string().uuid(),
    expectedVersion: z.string().min(10).max(40),
    fields: z.record(z.unknown()).refine((fields) => Object.keys(fields).length > 0, 'fields is empty'),
  })).min(1).max(MAX_DRAFT_BATCH),
});

registerTool({
  name: 'cards_drafts_update',
  description: `Save draft field edits for up to ${MAX_DRAFT_BATCH} cards in one lot. Send each card’s cardId, the version from lots_get as expectedVersion, and only the fields you are changing; omitted fields, photos, row order, shipping, and listing settings stay as they are. Uses the website’s validation. Each card comes back saved, unchanged, conflict (it changed since you read it), invalid, listed (cannot be edited), or not_found, with its saved values and new version. Saved cards wait for the seller to approve them on the LotLister website. This never lists, exports, or schedules anything.`,
  effect: 'draft',
  idempotent: true,
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot id from lots_list' },
      updates: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_DRAFT_BATCH,
        items: {
          type: 'object',
          properties: {
            cardId: { type: 'string' },
            expectedVersion: { type: 'string', description: 'version from lots_get or a previous save' },
            fields: { type: 'object', properties: draftPatchProperties, additionalProperties: false },
          },
          required: ['cardId', 'expectedVersion', 'fields'],
          additionalProperties: false,
        },
      },
    },
    required: ['lotId', 'updates'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const input = updatesSchema.parse(args);
    const outcome = await applyDraftUpdates(ctx.accountId, input.lotId, input.updates);
    return {
      ...outcome,
      published: false,
      next: 'The seller reviews these cards on the LotLister website and approves each one before it can be listed.',
    };
  },
});
