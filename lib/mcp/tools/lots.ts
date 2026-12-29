import { suggestedTurns } from '../../photo-suggestions';
import { MAX_ROTATION_CARDS, rotateCardPhotos } from '../../card-rotation';
import { cardBestOffer } from '../../card-best-offer';
import { DEFAULT_EXPORT_PROFILE } from '../../export-profile';
import { z } from 'zod';
import prisma from '../../prisma';
import { cardNeedsReview, isCardComplete, missingFieldLabels } from '../../card-completeness';
import { cardVersion, DRAFT_FIELDS, draftFieldValues, MAX_DRAFT_BATCH, parseDraftPatch, readReviewNotes, reviewFlags } from '../../card-drafts';
import { applyDraftUpdates } from '../../card-drafts-server';
import {
  CONDITION_FIELD_OPTIONS,
  CONDITION_TYPE_FIELD_OPTIONS,
  GRADE_FIELD_OPTIONS,
  GRADER_FIELD_OPTIONS,
  LISTING_TYPE_FIELD_OPTIONS,
  parseCardDefaults,
} from '../../card-fields';
import { createPhotoToken, orderCardPhotos, PHOTO_EDGE, type PhotoDetail } from '../../card-photos';
import { renderCardPhoto } from '../../card-photos-server';
import { getEbayPublicStatus } from '../../ebay';
import { getEtsySettingsView } from '../../etsy';
import { getSessionSecret } from '../../session';
import { searchCardSales } from '../../saved-sold-comps';
import {
  DEFAULT_LISTING_TYPE,
  listingTemplateName,
  EBAY_CARD_CATEGORIES,
  NON_SPORT_CATEGORIES,
  SPORTS_CATEGORIES,
  TCG_CATEGORIES,
} from '../../types';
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
  description: 'Read one lot, its seller defaults/export profile, and its cards in row order. Each card has cardId, row, version (pass as expectedVersion to cards_drafts_update), all editable draft fields (sport, ebayCategoryId, itemSpecifics, condition, conditionNotes, listPrice, suggestedPrice, priceComps, quantity, listingType, etc.), uncertain flags, review flags, ordered photoIds with front/back sides, what is still missing, whether it awaits seller review, and whether it is already listed. Listed cards cannot be edited. Read only.',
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
        exportProfile: true,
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
    const lotListingType = lot.exportProfile?.listingType ?? DEFAULT_LISTING_TYPE;
    return {
      id: lot.id,
      name: lot.name,
      completed: lot.completed,
      totalCards: lot._count.cardItems,
      offset: start,
      hasMore: start + lot.cardItems.length < lot._count.cardItems,
      lotDefaults: parseCardDefaults(lot.cardDefaults),
      exportProfile: lot.exportProfile
        ? {
            templateName: listingTemplateName(lot.exportProfile),
            bestOfferEnabled: lot.exportProfile.bestOfferEnabled,
            ebayCategory: lot.exportProfile.ebayCategory,
            listingType: lot.exportProfile.listingType,
            startPriceDefault: lot.exportProfile.startPriceDefault,
            durationDays: lot.exportProfile.durationDays,
            scheduleMode: lot.exportProfile.scheduleMode,
            freeShipping: lot.exportProfile.freeShipping,
            shippingService: lot.exportProfile.shippingService,
            shippingCost: lot.exportProfile.shippingCost,
            eachAdditionalItemCost: lot.exportProfile.eachAdditionalItemCost,
            handlingTimeDays: lot.exportProfile.handlingTimeDays,
            returnsAccepted: lot.exportProfile.returnsAccepted,
            returnWindowDays: lot.exportProfile.returnWindowDays,
            shippingCostPaidBy: lot.exportProfile.shippingCostPaidBy,
            itemLocation: [lot.exportProfile.itemLocationCity, lot.exportProfile.itemLocationState, lot.exportProfile.itemLocationZip].filter(Boolean).join(', '),
          }
        : null,
      editableFields: DRAFT_FIELDS,
      cards: lot.cardItems.map((card, index) => {
        const { photos, flags } = orderCardPhotos(card.images);
        const listed = isListed(card);
        const notes = readReviewNotes(card);
        return {
          cardId: card.id,
          row: start + index + 1,
          sortOrder: card.sortOrder,
          version: cardVersion(card),
          editable: !listed,
          listed: { ebayItemId: card.ebayItemId, etsyListingId: card.etsyListingId },
          awaitingReview: cardNeedsReview(card) && !listed,
          ebayOfferTerms: listed ? null : cardBestOffer(card, lot.exportProfile ?? DEFAULT_EXPORT_PROFILE),
          ready: isCardComplete(card),
          missing: missingFieldLabels(card),
          flags: reviewFlags(card, lotListingType),
          uncertain: notes.uncertain,
          suggestedPhotoRotations: notes.uncertain.flatMap(note => suggestedTurns(note, photos.map(p => ({ id: p.photoId })))),
          sport: card.category || null,
          fields: draftFieldValues(card),
          photoIds: photos.map((photo) => photo.photoId),
          photos,
          photoFlags: flags,
        };
      }),
    };
  },
});

registerTool({
  name: 'cards_listing_options_get',
  description: 'Read-only discovery of valid card sports/categories, eBay card categories, required and recommended card item specifics, typed condition options, graders, grades, listing types, title rules, connected marketplaces, and this account’s saved seller export profile templates (and optional lot profile). Does not change anything.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Optional lot id to also include that lot’s export profile and card defaults.' },
    },
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const input = z.object({ lotId: z.string().uuid().optional() }).parse(args ?? {});
    const [profiles, ebayStatus, etsySettings, lot] = await Promise.all([
      prisma.exportProfile.findMany({
        where: { lot: { userEmail: ctx.accountId } },
        orderBy: { updatedAt: 'desc' },
        take: 20,
        include: { lot: { select: { id: true, name: true } } },
      }),
      getEbayPublicStatus(ctx.accountId).catch(() => null),
      getEtsySettingsView(ctx.accountId).catch(() => null),
      input.lotId
        ? prisma.lot.findFirst({
            where: { id: input.lotId, userEmail: ctx.accountId },
            include: { exportProfile: true },
          })
        : Promise.resolve(null),
    ]);

    return {
      sportsAndCategories: {
        sports: SPORTS_CATEGORIES,
        tcg: TCG_CATEGORIES,
        nonSport: NON_SPORT_CATEGORIES,
        note: 'Never default a missing sport to Baseball. Leave sport blank/null if you cannot verify it.',
      },
      ebayCategories: EBAY_CARD_CATEGORIES,
      requiredFields: [
        'photos', 'title (<= 80 chars)', 'listPrice', 'sport', 'year', 'brand', 'set',
        'cardNumber', 'player', 'parallel (unless PSA import)', 'graded', 'condition (raw) or grader + grade (graded)', 'description',
      ],
      ebayItemSpecifics: {
        derivedAutomatically: [
          'Sport (or Game for TCG)', 'Player/Athlete', 'Card Name', 'Season', 'Year Manufactured',
          'Manufacturer', 'Set', 'Parallel/Variety', 'Features', 'Team', 'Card Number', 'Type', 'Graded', 'Autographed',
        ],
        overrideNote: 'Pass itemSpecifics as {"Autographed": "Yes", "Print Run": "99", "League": "MLB"} to add or override specifics.',
      },
      conditionTypes: CONDITION_TYPE_FIELD_OPTIONS,
      rawConditions: CONDITION_FIELD_OPTIONS,
      graders: GRADER_FIELD_OPTIONS,
      grades: GRADE_FIELD_OPTIONS,
      listingTypes: LISTING_TYPE_FIELD_OPTIONS,
      titleRules: {
        maxLength: 80,
        order: 'year, exact set, player, #cardNumber, then most important variation/grade/serial',
        exactSetRule: 'Never shorten an exact set name (for example, keep "Topps Chrome Update" intact, never shorten to "Topps Chrome").',
      },
      savedProfiles: profiles.map((p) => ({
        lotId: p.lot.id,
        lotName: p.lot.name,
        templateName: listingTemplateName(p),
        ebayCategory: p.ebayCategory,
        listingType: p.listingType,
        durationDays: p.durationDays,
        shippingService: p.shippingService,
        shippingCost: p.shippingCost,
        freeShipping: p.freeShipping,
        handlingTimeDays: p.handlingTimeDays,
        returnsAccepted: p.returnsAccepted,
        returnWindowDays: p.returnWindowDays,
        itemLocation: [p.itemLocationCity, p.itemLocationState, p.itemLocationZip].filter(Boolean).join(', '),
        updatedAt: p.updatedAt.toISOString(),
      })),
      lotProfile: lot
        ? {
            lotId: lot.id,
            lotName: lot.name,
            cardDefaults: parseCardDefaults(lot.cardDefaults),
            exportProfile: lot.exportProfile,
          }
        : null,
      marketplaces: {
        ebay: ebayStatus ? { configured: ebayStatus.configured, connected: ebayStatus.connected, ebayUserId: ebayStatus.ebayUserId } : null,
        etsy: etsySettings
          ? {
              configured: etsySettings.configured,
              connected: etsySettings.connected,
              shopName: etsySettings.shopName,
              shippingProfileId: etsySettings.shippingProfileId || null,
              readinessStateId: etsySettings.readinessStateId || null,
              returnPolicyId: etsySettings.returnPolicyId || null,
              taxonomyId: etsySettings.taxonomyId || null,
            }
          : null,
      },
    };
  },
});

const compLookupProperties = {
  ...Object.fromEntries(['sport', 'brand', 'set', 'player', 'cardNumber', 'team', 'parallel', 'variation',
    'attributes', 'grader', 'grade', 'condition', 'conditionNotes'].map((name) => [name, { type: 'string' }])),
  year: { type: 'integer' },
  graded: { type: 'boolean' },
  itemSpecifics: { type: 'object' },
};

registerTool({
  name: 'cards_comps_search',
  description: 'Look up sold prices for a card. If eBay Marketplace Insights returns no sales, look for up to three exact eBay sales saved in your workspace within the last year. The source identifies saved evidence. Returns a sold-search link even when there are no matches. Read only.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot id from lots_list' },
      cardId: { type: 'string', description: 'cardId from lots_get' },
      fields: {
        type: 'object',
        description: 'Optional card details from the photos, using draft field names. Searches before saving a new draft. Include condition or grader and grade, parallel, attributes and item specifics for exact saved matches.',
        properties: compLookupProperties,
        additionalProperties: false,
      },
    },
    required: ['lotId', 'cardId'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const input = z.object({
      lotId: z.string().uuid(), cardId: z.string().uuid(), fields: z.record(z.unknown()).optional(),
    }).parse(args);
    const card = await prisma.cardItem.findFirst({
      where: { id: input.cardId, lotId: input.lotId, lot: { userEmail: ctx.accountId } },
      include: { images: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!card) throw new Error('Card not found in this lot');
    const fields = input.fields ?? {};
    if (Object.keys(fields).some((field) => !Object.hasOwn(compLookupProperties, field))) {
      throw new Error('Use only card identification fields for a sold search');
    }
    const { data, errors } = parseDraftPatch(fields);
    if (errors.length) throw new Error(errors.join('. '));
    const result = await searchCardSales(ctx.accountId, { ...card, ...data });
    return {
      cardId: card.id,
      source: result.source,
      authorizedSoldDataAvailable: result.sales.length > 0 || !result.message,
      message: result.message ?? null,
      searchUrl: result.searchUrl,
      soldComps: result.source === 'saved_sold_comps' ? result.sales.map(({ soldAt, ...sale }) => sale) : result.sales.map((sale) => ({
        url: sale.url,
        title: sale.title,
        soldDate: sale.soldAt ? sale.soldAt.slice(0, 10) : null,
        price: sale.price,
        currency: 'USD',
        status: 'sold',
        source: 'ebay_marketplace_insights',
      })),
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
      note: 'Fill only what the photos show. Leave sport, parallel, condition, grade, and price blank/uncertain when you cannot verify them.',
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

const soldCompSchema = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'Direct https URL to the sold listing.' },
    title: { type: 'string', description: 'Title of the sold listing.' },
    soldDate: { type: 'string', description: 'YYYY-MM-DD sold date (not in the future).' },
    price: { type: 'number', description: 'Sold price in USD.' },
    currency: { type: 'string', enum: ['USD'] },
    status: { type: 'string', enum: ['sold'], description: 'Must be "sold". Never attach active/asking listings.' },
    matchQuality: { type: 'string', enum: ['exact', 'close', 'loose'] },
    source: { type: 'string', description: 'Data source name, e.g. ebay_marketplace_insights or ebay_sold.' },
    notes: { type: 'string', description: 'Optional note about the comp.' },
  },
  required: ['url', 'title', 'soldDate', 'price', 'status', 'matchQuality'],
  additionalProperties: false,
};

const draftPatchProperties = {
  title: { type: ['string', 'null'], maxLength: 80, description: 'Listing title, 80 chars max: year, exact set, player, #number, then variation/grade/serial. Never shorten exact set names like "Topps Chrome Update". Leave out to auto-compose.' },
  player: { type: ['string', 'null'], description: 'Player or character name.' },
  year: { type: ['integer', 'null'], description: 'Four-digit year printed on the card.' },
  sport: { type: ['string', 'null'], description: 'LotLister sport/category from cards_listing_options_get (e.g. Baseball, Football, Basketball). Never guess Baseball if unsure.' },
  brand: { type: ['string', 'null'] },
  set: { type: ['string', 'null'], description: 'Exact set name (e.g. "Chrome Update", not shortened to "Chrome").' },
  cardNumber: { type: ['string', 'null'] },
  team: { type: ['string', 'null'] },
  parallel: { type: ['string', 'null'], description: 'Subset or parallel. Leave it out unless the photos make it certain.' },
  variation: { type: ['string', 'null'] },
  attributes: { type: ['string', 'null'], description: 'For example RC, Auto, Patch, or a serial like 12/99.' },
  itemSpecifics: { type: ['object', 'null'], description: 'Optional eBay item specifics overrides, e.g. {"Autographed": "Yes", "Print Run": "99"}.' },
  description: { type: ['string', 'null'] },
  graded: { type: 'boolean', description: 'true for a slabbed card; false for raw.' },
  grader: { type: ['string', 'null'], description: 'For example PSA, BGS, SGC, CGC. Only for graded slabs.' },
  grade: { type: ['string', 'null'], description: '1 to 10, halves allowed. Only for graded slabs.' },
  certNumber: { type: ['string', 'null'] },
  condition: { type: ['string', 'null'], description: 'Raw cards: Near mint or better, Excellent, Very good, or Poor. Leave null when you cannot judge it from the photos.' },
  conditionNotes: { type: ['string', 'null'], maxLength: 1000, description: 'Visible flaws or surface/corner notes for eBay ConditionDescription.' },
  ebayCategoryId: { type: ['string', 'null'], description: 'Optional numeric eBay leaf category override (e.g. "261328"). null follows the lot/sport category.' },
  listingType: { type: ['string', 'null'], enum: ['Auction', 'BuyItNow', null], description: 'Per-card override for listing format. null follows the lot profile.' },
  quantity: { type: 'integer', minimum: 1, maximum: 999, description: 'Fixed-price quantity (1–999). Auctions must be 1.' },
  listPrice: { type: ['number', 'null'], description: 'Actual listing price in USD (separate from suggestedPrice). Leave blank unless seller confirmed or explicitly requested.' },
  suggestedPrice: { type: ['number', 'null'], description: 'Suggested USD price supported by at least one exact or close sold comp in priceComps. Leave null when comps do not support a price.' },
  priceComps: { type: ['array', 'null'], maxItems: 10, items: soldCompSchema, description: 'Sold-comp evidence backing suggestedPrice. Only status "sold" is allowed.' },
};

const updatesSchema = z.object({
  lotId: z.string().uuid(),
  updates: z.array(z.object({
    cardId: z.string().uuid(),
    expectedVersion: z.string().min(10).max(40),
    fields: z.record(z.unknown()),
    overwrite: z.array(z.string()).max(30).optional(),
    uncertain: z.array(z.object({
      field: z.string().min(1).max(40),
      reason: z.string().min(1).max(300),
    })).max(20).optional(),
  })).min(1).max(MAX_DRAFT_BATCH),
});

// A previewed correction can be accepted by the seller or a drafts client. Require
// a photo-only batch. Never interpret incoming text or ordinary draft saves as consent.
async function applyPendingRotations(accountId: string, { lotId, updates }: z.infer<typeof updatesSchema>) {
  if (updates.length > MAX_ROTATION_CARDS || updates.some(u => Object.keys(u.fields).length ||
      u.uncertain !== undefined || u.overwrite?.length !== 1 || u.overwrite[0] !== 'photos')) {
    throw new Error('Accept photo suggestions separately, with empty fields and only photos in overwrite.');
  }
  const cards = await prisma.cardItem.findMany({
    where: { lotId, lot: { userEmail: accountId }, id: { in: updates.map(u => u.cardId) } },
    select: { id: true, updatedAt: true, reviewNotes: true,
      images: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true } } },
  });
  const edits = updates.map(({ cardId, expectedVersion }) => {
    const card = cards.find(c => c.id === cardId);
    if (!card || cardVersion(card) !== expectedVersion) throw new Error('Card missing or changed. Refresh the lot.');
    const photos = readReviewNotes(card).uncertain.flatMap(note => suggestedTurns(note, card.images));
    if (!photos.length || new Set(photos.map(p => p.photoId)).size !== photos.length) {
      throw new Error('Missing or conflicting photo suggestions. Check the scans and use cards_photos_rotate.');
    }
    return { cardId, expectedVersion, photos };
  });
  return { lotId, ...await rotateCardPhotos(accountId, lotId, edits), published: false };
}

registerTool({
  name: 'cards_drafts_update',
  description: `Save draft field edits for up to ${MAX_DRAFT_BATCH} cards in one lot. Send each card’s cardId, the version from lots_get as expectedVersion, only the fields you are changing, and any uncertain fields with reasons. Omitted fields, photos, row order, existing manual seller edits, and lot defaults are preserved unless listed in overwrite. For a photo-only batch of up to 20 cards, use fields {} and overwrite ["photos"] to apply the existing suggestedPhotoRotations shown in lots_get after visually confirming them. Pass no other fields or notes. This changes draft image files and thumbnails, retains the originals, and requires fresh review. Uses the website’s validation and title rules (80 chars max; exact set preserved). suggestedPrice requires exact/close sold comps in priceComps (never active asks). Saved cards wait for the seller to approve them on the LotLister website, and any edit invalidates prior publish previews. Never lists or publishes anything.`,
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
            overwrite: { type: 'array', items: { type: 'string' }, description: 'Field names you explicitly intend to overwrite even if previously filled.' },
            uncertain: {
              type: 'array',
              items: {
                type: 'object',
                properties: { field: { type: 'string' }, reason: { type: 'string' } },
                required: ['field', 'reason'],
                additionalProperties: false,
              },
              description: 'Fields you could not verify from the photos or comps, shown to the seller in the review grid.',
            },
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
    if (input.updates.some(u => u.overwrite?.includes('photos'))) return applyPendingRotations(ctx.accountId, input);
    if (input.updates.some(u => !Object.keys(u.fields).length)) throw new Error('fields is empty');
    const outcome = await applyDraftUpdates(ctx.accountId, input.lotId, input.updates);
    return {
      ...outcome,
      published: false,
      next: 'The seller reviews flagged fields and prices on the LotLister website and approves selected rows before creating a publish preview.',
    };
  },
});
