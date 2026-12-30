import { dateKey, isRush, onDemand, type Queue } from './operations';
import { readOrderOptions } from './ebay-variants';
/**
 * Live seller numbers for the dashboard. Nothing here is cached except the player name
 * of a sold listing (item specifics never change), so every page load reflects eBay.
 *
 * Orders come from the Fulfillment API (sell.fulfillment.readonly); active and scheduled
 * listings from Trading GetMyeBaySelling; player names from Trading GetItem item specifics.
 */

import prisma from './prisma';
import { buildMarginCatalog, marketplaceItemCost, type MarginCatalog } from './etsy-listing';
import { allocateMarketplaceSales, marketplaceSaleKind, productExpenseShare } from './marketplace-sales';
import {
  decodeXml,
  EbayCredentials,
  getEbayCredentials,
  getValidEbayAccessToken,
  tradingCall,
} from './ebay';
import { toZonedTime } from 'date-fns-tz';
import { DateRangeKey, getComparisonDates } from './dates';
import {
  DASHBOARD_RANGES,
  DashboardData,
  DashboardSection,
  ListingsData,
  PlayerStat,
  RangeStats,
  RecentSale,
  SalesData,
  SalesSummary,
  ShippingData,
} from './dashboard-types';

const FULFILLMENT_URL = 'https://api.ebay.com/sell/fulfillment/v1/order';
const FINANCES_URL = 'https://apiz.ebay.com/sell/finances/v1/transaction';
const DAY_MS = 24 * 60 * 60 * 1000;
const ORDER_PAGE_SIZE = 200;
const MAX_ORDER_PAGES = 25;
const LISTING_PAGE_SIZE = 200;
const MAX_LISTING_PAGES = 25;
const PLAYER_LOOKUPS_PER_LOAD = 120;
const PLAYER_LOOKUP_CONCURRENCY = 6;
const TOP_PLAYERS = 10;
const RECENT_SALES = 8;
const RECONNECT_MESSAGE = 'Sign in with eBay again to let LotLister read your orders.';

/** Trading API error codes for a missing, expired, or revoked user token. */
const TRADING_AUTH_ERROR_CODES = new Set(['931', '932', '16110', '21916984', '21917053']);

class ReconnectError extends Error {}

interface Amount {
  value?: string;
}

interface OrderLineItem {
  lineItemId?: string;
  legacyTransactionId?: string;
  sku?: string;
  variationAspects?: {name:string;value:string}[];
  legacyItemId?: string;
  categoryId?: string;
  title?: string;
  quantity?: number;
  lineItemCost?: Amount;
  lineItemFulfillmentStatus?: string;
  lineItemFulfillmentInstructions?: { shipByDate?: string };
}

interface Order {
  orderId: string;
  creationDate: string;
  orderFulfillmentStatus?: string;
  orderPaymentStatus?: string;
  cancelStatus?: { cancelState?: string };
  pricingSummary?: { priceSubtotal?: Amount; deliveryCost?: Amount; priceDiscount?: Amount };
  paymentSummary?: { refunds?: { refundStatus?: string; amount?: Amount }[] };
  totalFeeBasisAmount?: Amount;
  totalMarketplaceFee?: Amount;
  lineItems?: OrderLineItem[];
}

function amount(value: Amount | undefined): number {
  const n = Number.parseFloat(value?.value ?? '');
  return Number.isFinite(n) ? n : 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

interface FinanceTransaction {
  feeType?: string;
  bookingEntry?: string;
  amount?: { value?: string; currency?: string };
}

/** Promoted-listing charges. Credits reduce the cost. Non-USD rows are skipped. */
export function sumPromotedAdFees(transactions: FinanceTransaction[]): number {
  let total = 0;
  for (const entry of transactions) {
    if ((entry.feeType ?? '').toUpperCase() !== 'AD_FEE') continue;
    if ((entry.amount?.currency ?? 'USD').toUpperCase() !== 'USD') continue;
    const value = Number.parseFloat(entry.amount?.value ?? '');
    if (!Number.isFinite(value)) continue;
    total += (entry.bookingEntry ?? 'DEBIT').toUpperCase() === 'CREDIT' ? -value : value;
  }
  return round2(total);
}

function applyAdFees(summary: SalesSummary, adFees: number | null) {
  summary.adFees = adFees;
  if (adFees != null) {
    summary.net = round2(summary.net - adFees);
    const productAds = round2(adFees * productExpenseShare(summary.productSales ?? 0, summary.excludedGrossSales ?? ((summary.cardSales ?? 0) + (summary.unclassifiedSales ?? 0))));
    summary.productAdFees = productAds;
    if (summary.estimatedProfit != null) summary.estimatedProfit = round2(summary.estimatedProfit - productAds);
    if (summary.dailyProfit && summary.dailyProfit.length > 0 && productAds !== 0) {
      const perDay = productAds / summary.dailyProfit.length;
      summary.dailyProfit = summary.dailyProfit.map((v) => round2(v - perDay));
    }
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function section<T>(result: PromiseSettledResult<T>, fallback: string): DashboardSection<T> {
  if (result.status === 'fulfilled') return { status: 'ok', data: result.value };
  if (result.reason instanceof ReconnectError) return { status: 'reconnect', message: result.reason.message };
  return { status: 'error', message: errorMessage(result.reason, fallback) };
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

// ---------------------------------------------------------------------------
// Fulfillment API
// ---------------------------------------------------------------------------

async function fetchOrders(accessToken: string, filter: string): Promise<Order[]> {
  const orders: Order[] = [];
  for (let page = 0; page < MAX_ORDER_PAGES; page++) {
    const offset = page * ORDER_PAGE_SIZE;
    const response = await fetch(`${FULFILLMENT_URL}?filter=${filter}&limit=${ORDER_PAGE_SIZE}&offset=${offset}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
      },
      cache: 'no-store',
    });

    if (response.status === 401 || response.status === 403) {
      throw new ReconnectError(RECONNECT_MESSAGE);
    }
    const body = (await response.json().catch(() => null)) as
      | { orders?: Order[]; total?: number; errors?: { message?: string }[] }
      | null;
    if (!response.ok) {
      throw new Error(body?.errors?.[0]?.message || `eBay orders request failed (${response.status})`);
    }

    const batch = body?.orders ?? [];
    orders.push(...batch);
    const total = body?.total ?? 0;
    if (batch.length < ORDER_PAGE_SIZE || offset + batch.length >= total) break;
  }
  return orders;
}

function isCountableSale(order: Order): boolean {
  if (order.cancelStatus?.cancelState === 'CANCELED') return false;
  const payment = order.orderPaymentStatus ?? '';
  return payment === 'PAID' || payment === 'PARTIALLY_REFUNDED';
}

function orderGross(order: Order): number {
  const pricing = order.pricingSummary;
  // The fee basis may include marketplace-collected tax. Prefer actual item and shipping values.
  if (pricing?.priceSubtotal?.value != null) return amount(pricing.priceSubtotal) + amount(pricing.deliveryCost) - Math.abs(amount(pricing.priceDiscount));
  return amount(order.totalFeeBasisAmount);
}

/** Buyer-paid postage is neutral in this estimate; actual label costs and actual
 * card acquisition costs are not known. Unmatched items use the configured default.
 * Preserve net proceeds separately; never label them profit.
 */
function orderMarginCost(order: Order, catalog: MarginCatalog, fallbackRate: number, cardIds: Set<string>, productIds: Set<string>) {
  const lines = (order.lineItems ?? []).map((line) => ({
    amount: amount(line.lineItemCost),
    quantity: line.quantity ?? 1,
    sku: line.sku,
    title: line.title,
    options: line.variationAspects?.map((option) => option.value).join(' ') || '',
    knownCard: Boolean(line.legacyItemId && cardIds.has(line.legacyItemId)),
    knownProduct: Boolean(line.legacyItemId && productIds.has(line.legacyItemId)),
    categoryId: line.categoryId,
  }));
  const lineTotal = lines.reduce((sum, line) => sum + line.amount, 0);
  const merchandise = order.pricingSummary?.priceSubtotal?.value != null
    ? amount(order.pricingSummary.priceSubtotal) - Math.abs(amount(order.pricingSummary.priceDiscount))
    : lineTotal;
  const sorted = lines.map((line) => ({ ...line, kind: marketplaceSaleKind(line, catalog, fallbackRate) }));
  const sales = allocateMarketplaceSales(sorted, merchandise, orderRefunds(order));
  const costs = sorted.filter((line) => line.kind === 'product').map((line) => marketplaceItemCost(line, catalog, fallbackRate));
  return {
    ...sales,
    merchandise: sales.productSales,
    productFees: amount(order.totalMarketplaceFee) * sales.productShare,
    productRefunds: orderRefunds(order) * sales.productShare,
    itemCost: costs.reduce((sum, line) => sum + line.cost, 0),
    defaultCostLines: costs.filter((line) => !line.matched).length,
  };
}

function orderRefunds(order: Order): number {
  return (order.paymentSummary?.refunds ?? [])
    .filter((refund) => refund.refundStatus === 'REFUNDED')
    .reduce((sum, refund) => sum + amount(refund.amount), 0);
}

// ---------------------------------------------------------------------------
// Trading API
// ---------------------------------------------------------------------------

function tradingFailure(text: string, fallback: string): Error {
  const codes = [...text.matchAll(/<ErrorCode>([^<]+)<\/ErrorCode>/g)].map((m) => m[1].trim());
  if (codes.some((code) => TRADING_AUTH_ERROR_CODES.has(code))) {
    return new ReconnectError('Your eBay sign-in expired. Sign in with eBay again.');
  }
  const message =
    text.match(/<LongMessage>([\s\S]*?)<\/LongMessage>/)?.[1] ||
    text.match(/<ShortMessage>([\s\S]*?)<\/ShortMessage>/)?.[1];
  return new Error(message ? decodeXml(message.trim()) : fallback);
}

function tradingOk(text: string): boolean {
  const ack = text.match(/<Ack>([^<]+)<\/Ack>/)?.[1] ?? '';
  return ack === 'Success' || ack === 'Warning';
}

function xmlNumber(block: string, tag: string): number {
  const raw = block.match(new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`))?.[1];
  const n = raw ? Number.parseFloat(raw) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function getMyeBaySellingXml(page: number): string {
  const scheduled =
    page === 1
      ? '<ScheduledList><Include>true</Include><Pagination><EntriesPerPage>1</EntriesPerPage><PageNumber>1</PageNumber></Pagination></ScheduledList>'
      : '';
  return `<?xml version="1.0" encoding="utf-8"?>
<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ErrorLanguage>en_US</ErrorLanguage>
  <ActiveList>
    <Include>true</Include>
    <IncludeWatchCount>true</IncludeWatchCount>
    <Pagination><EntriesPerPage>${LISTING_PAGE_SIZE}</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination>
  </ActiveList>
  ${scheduled}
  <SoldList><Include>false</Include></SoldList>
  <UnsoldList><Include>false</Include></UnsoldList>
</GetMyeBaySellingRequest>`;
}

async function fetchListings(creds: EbayCredentials, accessToken: string): Promise<ListingsData> {
  const result: ListingsData = { count: 0, value: 0, watchers: 0, scheduled: 0 };

  for (let page = 1; page <= MAX_LISTING_PAGES; page++) {
    const { text } = await tradingCall(creds, accessToken, 'GetMyeBaySelling', getMyeBaySellingXml(page));
    if (!tradingOk(text)) throw tradingFailure(text, 'eBay did not return your listings');

    if (page === 1) {
      const scheduledBlock = text.match(/<ScheduledList>([\s\S]*?)<\/ScheduledList>/)?.[1] ?? '';
      result.scheduled = xmlNumber(scheduledBlock, 'TotalNumberOfEntries');
    }

    const active = text.match(/<ActiveList>([\s\S]*?)<\/ActiveList>/)?.[1];
    if (!active) break;
    if (page === 1) result.count = xmlNumber(active, 'TotalNumberOfEntries');

    for (const match of active.matchAll(/<Item>([\s\S]*?)<\/Item>/g)) {
      const item = match[1];
      const price = xmlNumber(item, 'CurrentPrice');
      const quantity = xmlNumber(item, 'QuantityAvailable') || 1;
      result.value += price * quantity;
      result.watchers += xmlNumber(item, 'WatchCount');
    }

    const pages = xmlNumber(active, 'TotalNumberOfPages');
    if (page >= pages) break;
  }

  result.value = round2(result.value);
  return result;
}

export async function getEbayActiveListings(userEmail: string, limit = 25): Promise<{
  account: string | null;
  count: number;
  scheduled: number;
  listings: { itemId: string; title: string; price: number; quantity: number; watchers: number; url: string }[];
}> {
  const creds = await getEbayCredentials();
  if (!creds) throw new Error('eBay is not configured on the server');
  const connection = await prisma.ebayConnection.findUnique({ where: { userEmail } });
  if (!connection) throw new Error('Sign in with eBay in LotLister before reading listings');
  const accessToken = await getValidEbayAccessToken(userEmail);
  const pageSize = Math.min(Math.max(limit, 1), 50);
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ErrorLanguage>en_US</ErrorLanguage>
  <ActiveList>
    <Include>true</Include>
    <IncludeWatchCount>true</IncludeWatchCount>
    <Pagination><EntriesPerPage>${pageSize}</EntriesPerPage><PageNumber>1</PageNumber></Pagination>
  </ActiveList>
  <ScheduledList><Include>true</Include><Pagination><EntriesPerPage>1</EntriesPerPage><PageNumber>1</PageNumber></Pagination></ScheduledList>
  <SoldList><Include>false</Include></SoldList>
  <UnsoldList><Include>false</Include></UnsoldList>
</GetMyeBaySellingRequest>`;
  const { text } = await tradingCall(creds, accessToken, 'GetMyeBaySelling', xml);
  if (!tradingOk(text)) throw tradingFailure(text, 'eBay did not return your listings');
  const active = text.match(/<ActiveList>([\s\S]*?)<\/ActiveList>/)?.[1] ?? '';
  const scheduledBlock = text.match(/<ScheduledList>([\s\S]*?)<\/ScheduledList>/)?.[1] ?? '';
  const listings = [...active.matchAll(/<Item>([\s\S]*?)<\/Item>/g)].slice(0, pageSize).map((match) => {
    const item = match[1];
    const itemId = item.match(/<ItemID>([^<]+)<\/ItemID>/)?.[1]?.trim() ?? '';
    const title = decodeXml(item.match(/<Title>([\s\S]*?)<\/Title>/)?.[1]?.trim() ?? '');
    return {
      itemId,
      title,
      price: xmlNumber(item, 'CurrentPrice'),
      quantity: xmlNumber(item, 'QuantityAvailable') || 1,
      watchers: xmlNumber(item, 'WatchCount'),
      url: itemId ? `https://www.ebay.com/itm/${itemId}` : '',
    };
  });
  return {
    account: connection.ebayUsername ?? connection.ebayUserId,
    count: xmlNumber(active, 'TotalNumberOfEntries'),
    scheduled: xmlNumber(scheduledBlock, 'TotalNumberOfEntries'),
    listings,
  };
}

const PLAYER_SPECIFICS = ['player/athlete', 'player', 'athlete', 'character', 'card name'];

function playerFromItemSpecifics(xml: string): string | null {
  const specifics = xml.match(/<ItemSpecifics>([\s\S]*?)<\/ItemSpecifics>/)?.[1];
  if (!specifics) return null;
  const values = new Map<string, string>();
  for (const match of specifics.matchAll(/<NameValueList>([\s\S]*?)<\/NameValueList>/g)) {
    const name = match[1].match(/<Name>([\s\S]*?)<\/Name>/)?.[1];
    const value = match[1].match(/<Value>([\s\S]*?)<\/Value>/)?.[1];
    if (name && value) values.set(decodeXml(name).trim().toLowerCase(), decodeXml(value).trim());
  }
  for (const key of PLAYER_SPECIFICS) {
    const value = values.get(key);
    if (value) return value;
  }
  return null;
}

function normalizePlayer(name: string | null | undefined): string | null {
  const cleaned = (name ?? '').replace(/\s+/g, ' ').trim();
  return cleaned && cleaned.toLowerCase() !== 'n/a' ? cleaned : null;
}

const BACKGROUND_PLAYER_LOOKUPS = 30;
const activePlayerBackfills = new Set<string>();

async function fetchMissingPlayers(
  itemIds: string[],
  creds: EbayCredentials,
  accessToken: string,
  players?: Map<string, string | null>
): Promise<void> {
  if (itemIds.length === 0) return;
  await mapLimit(itemIds, PLAYER_LOOKUP_CONCURRENCY, async (itemId) => {
    try {
      const { text } = await tradingCall(
        creds,
        accessToken,
        'GetItem',
        `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${itemId.replace(/\D/g, '')}</ItemID>
  <IncludeItemSpecifics>true</IncludeItemSpecifics>
</GetItemRequest>`
      );
      if (!text.includes('<Ack>')) return;
      const player = tradingOk(text) ? normalizePlayer(playerFromItemSpecifics(text)) : null;
      players?.set(itemId, player);
      await prisma.ebayItemPlayer.upsert({
        where: { itemId },
        create: { itemId, player },
        update: { player, fetchedAt: new Date() },
      });
    } catch {
      // Network hiccup: leave it for the next load.
    }
  });
}

function schedulePlayerBackfill(
  userEmail: string,
  missing: string[],
  creds: EbayCredentials,
  accessToken: string
): void {
  if (missing.length === 0 || activePlayerBackfills.has(userEmail)) return;
  activePlayerBackfills.add(userEmail);
  const batch = missing.slice(0, BACKGROUND_PLAYER_LOOKUPS);
  void fetchMissingPlayers(batch, creds, accessToken)
    .catch(() => undefined)
    .finally(() => {
      activePlayerBackfills.delete(userEmail);
    });
}

/** Map eBay item id -> player, from the user's own cards first, then the lookup cache, then GetItem. */
async function resolvePlayers(
  userEmail: string,
  itemIds: string[],
  creds: EbayCredentials,
  accessToken: string,
  deferRemoteLookups = false
): Promise<{ players: Map<string, string | null>; pending: number; cardIds: Set<string>; productIds: Set<string> }> {
  const cardIds = new Set<string>(), productIds = new Set<string>();
  const players = new Map<string, string | null>();
  const unique = [...new Set(itemIds)];

  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const [cards, cached, mappedProducts] = await Promise.all([
      prisma.cardItem.findMany({
        where: { ebayItemId: { in: chunk }, lot: { userEmail } },
        select: { ebayItemId: true, name: true },
      }),
      prisma.ebayItemPlayer.findMany({ where: { itemId: { in: chunk } } }),
      prisma.ebayProductListing.findMany({ where: { userEmail, ebayItemId: { in: chunk } }, select: { ebayItemId: true } }),
    ]);
    for (const product of mappedProducts) if (product.ebayItemId) productIds.add(product.ebayItemId);
    for (const row of cached) players.set(row.itemId, normalizePlayer(row.player));
    for (const card of cards) {
      if (card.ebayItemId) cardIds.add(card.ebayItemId);
      const name = normalizePlayer(card.name);
      if (card.ebayItemId && name) players.set(card.ebayItemId, name);
    }
  }

  const missing = unique.filter((id) => !players.has(id));
  if (deferRemoteLookups) {
    schedulePlayerBackfill(userEmail, missing, creds, accessToken);
    return { players, pending: missing.length, cardIds, productIds };
  }

  const batch = missing.slice(0, PLAYER_LOOKUPS_PER_LOAD);
  await fetchMissingPlayers(batch, creds, accessToken, players);

  return { players, pending: unique.filter((id) => !players.has(id)).length, cardIds, productIds };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function localDay(time: number, tzOffsetMinutes: number): number {
  return Math.floor((time - tzOffsetMinutes * 60_000) / DAY_MS);
}

function buildRangeStats(
  orders: Order[],
  days: number,
  now: number,
  tzOffsetMinutes: number,
  players: Map<string, string | null>,
  catalog: MarginCatalog,
  fallbackRate: number,
  cardIds: Set<string>, productIds: Set<string>
): RangeStats {
  const since = now - days * DAY_MS;
  const today = localDay(now, tzOffsetMinutes);
  const daily = new Array<number>(days).fill(0);
  const dailyCardSales = daily.slice();
  let gross = 0;
  let itemCost = 0, estimatedProfit = 0, defaultCostLines = 0, productSales = 0, cardSales = 0, unclassifiedSales = 0, excludedGrossSales = 0, productFees = 0;
  let fees = 0;
  let refunds = 0;
  let orderCount = 0;
  let units = 0;
  let itemRevenue = 0;
  let unidentifiedUnits = 0;
  const byPlayer = new Map<string, PlayerStat>();

  for (const order of orders) {
    const created = Date.parse(order.creationDate);
    if (!Number.isFinite(created) || created < since) continue;

    const orderGrossValue = orderGross(order);
    gross += orderGrossValue;
    const cost = orderMarginCost(order, catalog, fallbackRate, cardIds, productIds);
    productSales += cost.productSales; cardSales += cost.cardSales; unclassifiedSales += cost.unclassifiedSales; excludedGrossSales += cost.excludedGrossSales; productFees += cost.productFees;
    itemCost += cost.itemCost; defaultCostLines += cost.defaultCostLines;
    estimatedProfit += cost.merchandise - cost.itemCost - cost.productFees - cost.productRefunds;
    fees += amount(order.totalMarketplaceFee);
    refunds += orderRefunds(order);
    orderCount += 1;

    const bucket = days - 1 - (today - localDay(created, tzOffsetMinutes));
    if (bucket >= 0 && bucket < days) { daily[bucket] += orderGrossValue; dailyCardSales[bucket] += cost.cardSales; }

    for (const line of order.lineItems ?? []) {
      const quantity = line.quantity ?? 1;
      const cost = amount(line.lineItemCost);
      units += quantity;
      itemRevenue += cost;

      const player = line.legacyItemId ? players.get(line.legacyItemId) : null;
      if (!player) {
        unidentifiedUnits += quantity;
        continue;
      }
      const key = player.toLowerCase();
      const stat = byPlayer.get(key) ?? { name: player, units: 0, revenue: 0 };
      stat.units += quantity;
      stat.revenue += cost;
      byPlayer.set(key, stat);
    }
  }

  const topPlayers = [...byPlayer.values()]
    .sort((a, b) => b.units - a.units || b.revenue - a.revenue)
    .slice(0, TOP_PLAYERS)
    .map((stat) => ({ ...stat, revenue: round2(stat.revenue) }));

  return {
    summary: {
      gross: round2(gross),
      net: round2(gross - fees - refunds),
      estimatedProfit: round2(estimatedProfit),
      itemCost: round2(itemCost),
      defaultCostLines,
      productSales: round2(productSales), cardSales: round2(cardSales), unclassifiedSales: round2(unclassifiedSales), excludedGrossSales: round2(excludedGrossSales), productFees: round2(productFees),
      dailyCardSales: dailyCardSales.map(round2),
      fees: round2(fees),
      adFees: null,
      refunds: round2(refunds),
      orders: orderCount,
      units,
      avgItemPrice: units > 0 ? round2(itemRevenue / units) : 0,
      daily: daily.map(round2),
    },
    players: topPlayers,
    unidentifiedUnits,
  };
}

const NY = 'America/New_York';

function nyDay(time: number): number {
  const zoned = toZonedTime(new Date(time), NY);
  return Math.floor(Date.UTC(zoned.getFullYear(), zoned.getMonth(), zoned.getDate()) / DAY_MS);
}

/** Same totals as buildRangeStats, for an arbitrary inclusive window (Today, Yesterday, or a custom range). */
function buildWindowStats(
  orders: Order[],
  from: Date,
  to: Date,
  players: Map<string, string | null>,
  catalog: MarginCatalog,
  fallbackRate: number,
  cardIds: Set<string>, productIds: Set<string>
): RangeStats {
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const start = nyDay(fromMs);
  const days = Math.max(1, nyDay(toMs) - start + 1);
  const daily = new Array<number>(days).fill(0);
  const dailyOrders = daily.slice(), dailyUnits = daily.slice(), dailyProfit = daily.slice(), dailyCardSales = daily.slice();
  let gross = 0;
  let itemCost = 0, estimatedProfit = 0, defaultCostLines = 0, productSales = 0, cardSales = 0, unclassifiedSales = 0, excludedGrossSales = 0, productFees = 0;
  let fees = 0;
  let refunds = 0;
  let orderCount = 0;
  let units = 0;
  let itemRevenue = 0;
  let unidentifiedUnits = 0;
  const byPlayer = new Map<string, PlayerStat>();

  for (const order of orders) {
    const created = Date.parse(order.creationDate);
    if (!Number.isFinite(created) || created < fromMs || created > toMs) continue;

    const orderGrossValue = orderGross(order);
    const orderFee = amount(order.totalMarketplaceFee);
    const orderRefund = orderRefunds(order);
    gross += orderGrossValue;
    const cost = orderMarginCost(order, catalog, fallbackRate, cardIds, productIds);
    productSales += cost.productSales; cardSales += cost.cardSales; unclassifiedSales += cost.unclassifiedSales; excludedGrossSales += cost.excludedGrossSales; productFees += cost.productFees;
    const profit = cost.merchandise - cost.itemCost - cost.productFees - cost.productRefunds;
    itemCost += cost.itemCost; defaultCostLines += cost.defaultCostLines;
    estimatedProfit += profit;
    fees += orderFee;
    refunds += orderRefund;
    orderCount += 1;

    const bucket = Math.min(nyDay(created) - start, daily.length - 1);
    if (bucket >= 0) {
      daily[bucket] += orderGrossValue;
      dailyOrders[bucket]++;
      dailyUnits[bucket] += (order.lineItems||[]).reduce((sum,line)=>sum+(line.quantity??1),0);
      dailyProfit[bucket] += profit;
      dailyCardSales[bucket] += cost.cardSales;
    }

    for (const line of order.lineItems ?? []) {
      const quantity = line.quantity ?? 1;
      const cost = amount(line.lineItemCost);
      units += quantity;
      itemRevenue += cost;
      const player = line.legacyItemId ? players.get(line.legacyItemId) : null;
      if (!player) {
        unidentifiedUnits += quantity;
        continue;
      }
      const key = player.toLowerCase();
      const stat = byPlayer.get(key) ?? { name: player, units: 0, revenue: 0 };
      stat.units += quantity;
      stat.revenue += cost;
      byPlayer.set(key, stat);
    }
  }

  const topPlayers = [...byPlayer.values()]
    .sort((a, b) => b.units - a.units || b.revenue - a.revenue)
    .slice(0, TOP_PLAYERS)
    .map((stat) => ({ ...stat, revenue: round2(stat.revenue) }));

  return {
    summary: {
      gross: round2(gross),
      net: round2(gross - fees - refunds),
      estimatedProfit: round2(estimatedProfit),
      itemCost: round2(itemCost),
      defaultCostLines,
      productSales: round2(productSales), cardSales: round2(cardSales), unclassifiedSales: round2(unclassifiedSales), excludedGrossSales: round2(excludedGrossSales), productFees: round2(productFees),
      dailyCardSales: dailyCardSales.map(round2),
      fees: round2(fees),
      adFees: null,
      refunds: round2(refunds),
      orders: orderCount,
      units,
      avgItemPrice: units > 0 ? round2(itemRevenue / units) : 0,
      daily: daily.map(round2), dailyOrders, dailyUnits, dailyProfit: dailyProfit.map(round2),
    },
    players: topPlayers,
    unidentifiedUnits,
  };
}

/** Promoted listing charges in the window. Null when this sign-in cannot read the finances ledger. */
async function fetchPromotedAdFees(accessToken: string, from: Date, to: Date): Promise<number | null> {
  const transactions: FinanceTransaction[] = [];
  for (let page = 0; page < 10; page += 1) {
    const offset = page * 200;
    const filter = `transactionDate:[${from.toISOString()}..${to.toISOString()}],feeType:{AD_FEE}`;
    const url = new URL(FINANCES_URL);
    url.searchParams.set('filter', filter);
    url.searchParams.set('limit', '200');
    url.searchParams.set('offset', String(offset));
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
      },
      cache: 'no-store',
    });
    if (response.status === 401 || response.status === 403) return null;
    const body = (await response.json().catch(() => null)) as { transactions?: FinanceTransaction[]; total?: number } | null;
    if (!response.ok) return null;
    const batch = body?.transactions ?? [];
    transactions.push(...batch);
    const total = body?.total ?? batch.length;
    if (batch.length < 200 || offset + batch.length >= total) break;
  }
  return sumPromotedAdFees(transactions);
}

export interface EbayDashboardOptions {
  /** Return cached player mappings immediately and look up missing items in the background. */
  deferPlayerLookups?: boolean;
  /** Optional cache wrapper around the expensive GetMyeBaySelling active-listings crawl. */
  loadListings?: (loader: () => Promise<ListingsData>) => Promise<ListingsData>;
}

async function fetchSales(
  userEmail: string,
  creds: EbayCredentials,
  accessToken: string,
  now: number,
  tzOffsetMinutes: number,
  window?: { from: Date; to: Date; key?: DateRangeKey | null },
  options?: EbayDashboardOptions
): Promise<SalesData> {
  const longest = Math.max(...DASHBOARD_RANGES);
  const comparison = window ? getComparisonDates(window.key ?? null, window.from, window.to) : null;
  const sinceMs = window
    ? Math.min(window.from.getTime(), comparison?.prevFrom.getTime() ?? window.from.getTime())
    : now - longest * DAY_MS;
  const since = new Date(sinceMs).toISOString();

  const [rawOrders, currentAds, priorAds, settings, products] = await Promise.all([
    fetchOrders(accessToken, `creationdate:%5B${since}..%5D`),
    window ? fetchPromotedAdFees(accessToken, window.from, window.to) : Promise.resolve(null),
    window && comparison ? fetchPromotedAdFees(accessToken, comparison.prevFrom, comparison.prevTo) : Promise.resolve(0),
    prisma.appSetting.findFirst({ select: { defaultMarginPercent: true } }),
    prisma.catalogItem.findMany({ where: { type: "product", status: "active" }, select: { sku: true, title: true, marginPercentOverride: true, sellingPrice: true } }),
  ]);
  const fallbackRate = Math.max(0, Math.min(100, settings?.defaultMarginPercent ?? 35)) / 100;
  const catalog = buildMarginCatalog(products.map((product) => ({ sku: product.sku, title: product.title, marginPercent: product.marginPercentOverride ?? fallbackRate * 100, sellingPrice: product.sellingPrice == null ? null : Number(product.sellingPrice) })));
  const orders = rawOrders.filter(isCountableSale);

  const itemIds = orders.flatMap((order) =>
    (order.lineItems ?? []).map((line) => line.legacyItemId).filter((id): id is string => Boolean(id))
  );
  const { players, pending, cardIds, productIds } = await resolvePlayers(
    userEmail,
    itemIds,
    creds,
    accessToken,
    Boolean(options?.deferPlayerLookups)
  );

  const focus = window ? buildWindowStats(orders, window.from, window.to, players, catalog, fallbackRate, cardIds, productIds) : null;
  const ranges = focus
    ? ({ '7': focus, '30': focus, '90': focus } as SalesData['ranges'])
    : (Object.fromEntries(
        DASHBOARD_RANGES.map((days) => [String(days), buildRangeStats(orders, days, now, tzOffsetMinutes, players, catalog, fallbackRate, cardIds, productIds)])
      ) as SalesData['ranges']);

  const selectedFocus = focus ?? ranges['30'];
  const priorStats = comparison ? buildWindowStats(orders, comparison.prevFrom, comparison.prevTo, players, catalog, fallbackRate, cardIds, productIds) : null;
  if (window) {
    applyAdFees(selectedFocus.summary, currentAds);
    if (priorStats && priorAds != null) applyAdFees(priorStats.summary, priorAds);
  }
  const prior = priorStats
    ? {
        daily: priorStats.summary.daily,
        dailyOrders: priorStats.summary.dailyOrders,
        dailyUnits: priorStats.summary.dailyUnits,
        dailyProfit: priorStats.summary.dailyProfit,
        gross: priorStats.summary.gross,
        net: priorStats.summary.net,
        estimatedProfit: priorStats.summary.estimatedProfit,
        cardSales: priorStats.summary.cardSales, dailyCardSales: priorStats.summary.dailyCardSales,
        orders: priorStats.summary.orders,
        units: priorStats.summary.units,
      }
    : undefined;

  const recent: RecentSale[] = orders
    .slice()
    .sort((a, b) => Date.parse(b.creationDate) - Date.parse(a.creationDate))
    .flatMap((order) =>
      (order.lineItems ?? []).map((line) => ({
        itemId: line.legacyItemId ?? null,
        title: line.title ?? 'eBay item',
        price: round2(amount(line.lineItemCost)),
        quantity: line.quantity ?? 1,
        soldAt: order.creationDate,
        player: line.legacyItemId ? players.get(line.legacyItemId) ?? null : null,
      }))
    )
    .slice(0, RECENT_SALES);

  return { ranges, focus: selectedFocus, prior, recent, pendingLookups: pending };
}

async function fetchShipping(accessToken: string, now: number): Promise<ShippingData> {
  const orders = (await fetchOrders(accessToken, 'orderfulfillmentstatus:%7BNOT_STARTED%7CIN_PROGRESS%7D')).filter(
    isCountableSale
  );
  let units = 0;
  let overdue = 0;
  let nextShipBy: number | null = null;

  for (const order of orders) {
    let orderShipBy: number | null = null;
    for (const line of order.lineItems ?? []) {
      if (line.lineItemFulfillmentStatus === 'FULFILLED') continue;
      units += line.quantity ?? 1;
      const shipBy = Date.parse(line.lineItemFulfillmentInstructions?.shipByDate ?? '');
      if (Number.isFinite(shipBy)) orderShipBy = orderShipBy === null ? shipBy : Math.min(orderShipBy, shipBy);
    }
    if (orderShipBy === null) continue;
    if (orderShipBy < now) overdue += 1;
    else nextShipBy = nextShipBy === null ? orderShipBy : Math.min(nextShipBy, orderShipBy);
  }

  return {
    orders: orders.length,
    units,
    overdue,
    nextShipBy: nextShipBy === null ? null : new Date(nextShipBy).toISOString(),
  };
}

export async function getDashboardData(
  userEmail: string,
  tzOffsetMinutes: number,
  window?: { from: Date; to: Date; key?: DateRangeKey | null },
  options?: EbayDashboardOptions
): Promise<DashboardData> {
  const now = Date.now();
  const empty = { status: 'error', message: '' } as const;
  const base = { fetchedAt: new Date(now).toISOString(), sales: empty, shipping: empty, listings: empty };

  const creds = await getEbayCredentials();
  if (!creds) return { ...base, state: 'not_configured', account: null };

  const connection = await prisma.ebayConnection.findUnique({ where: { userEmail } });
  if (!connection) return { ...base, state: 'not_connected', account: null };
  const account = connection.ebayUsername ?? connection.ebayUserId ?? null;

  let accessToken: string;
  try {
    accessToken = await getValidEbayAccessToken(userEmail);
  } catch (error) {
    const reconnect = { status: 'reconnect', message: errorMessage(error, RECONNECT_MESSAGE) } as const;
    return { ...base, state: 'ok', account, sales: reconnect, shipping: reconnect, listings: reconnect };
  }

  const runListings = () => fetchListings(creds, accessToken);
  const [sales, shipping, listings] = await Promise.allSettled([
    fetchSales(userEmail, creds, accessToken, now, tzOffsetMinutes, window, options),
    fetchShipping(accessToken, now),
    options?.loadListings ? options.loadListings(runListings) : runListings(),
  ]);

  return {
    ...base,
    state: 'ok',
    account,
    sales: section(sales, 'Could not load sales from eBay'),
    shipping: section(shipping, 'Could not load orders from eBay'),
    listings: section(listings, 'Could not load listings from eBay'),
  };
}
export async function ebayQueue(userEmail: string): Promise<Queue> {
  const token = await getValidEbayAccessToken(userEmail);
  const raw = await fetchOrders(token, 'orderfulfillmentstatus:%7BNOT_STARTED%7CIN_PROGRESS%7D');
  const warnings =
    raw.length >= ORDER_PAGE_SIZE * MAX_ORDER_PAGES
      ? ['Order limit reached. Check Seller Hub for more orders.']
      : [];
  const orders: Queue['orders'] = [];
  const candidates = raw
    .filter(isCountableSale)
    .filter(
      (o) =>
        /^[0-9-]+$/.test(o.orderId) &&
        o.lineItems?.some((l) => onDemand(l.title || '') && !l.variationAspects?.length),
    );
  const extra = new Map<string, string>();
  if (candidates.length) {
    try {
      const credentials = await getEbayCredentials();
      if (credentials)
        for (let i = 0; i < candidates.length; i += 20) {
          const ids = candidates
            .slice(i, i + 20)
            .map((o) => '<OrderID>' + o.orderId + '</OrderID>')
            .join('');
          const xml =
            '<GetOrdersRequest xmlns="urn:ebay:apis:eBLBaseComponents"><OrderIDArray>' +
            ids +
            '</OrderIDArray><DetailLevel>ReturnAll</DetailLevel></GetOrdersRequest>';
          const { text } = await tradingCall(credentials, token, 'GetOrders', xml);
          for (const [key, value] of readOrderOptions(text)) extra.set(key, value);
        }
    } catch {
      warnings.push('Some eBay variations could not be fetched. Check items flagged for review.');
    }
  }
  for (const o of raw.filter(isCountableSale)) {
    const lines = (o.lineItems || []).flatMap((l, i) => {
      if (l.lineItemFulfillmentStatus === 'FULFILLED' || !l.quantity) return [];
      const uncertain =
        l.lineItemFulfillmentStatus === 'IN_PROGRESS' ||
        (!l.lineItemFulfillmentStatus && o.orderFulfillmentStatus === 'IN_PROGRESS');
      const prefix = o.orderId + ':' + l.legacyItemId;
      const variant =
        l.variationAspects?.map((v) => v.value).join(' / ') ||
        extra.get(prefix + ':' + l.legacyTransactionId) ||
        extra.get(prefix) ||
        '';
      return [
        {
          id: l.lineItemId || String(i),
          qty: l.quantity,
          title: l.title || 'eBay item',
          variant,
          sku: l.sku,
          due: dateKey(l.lineItemFulfillmentInstructions?.shipByDate),
          review:
            uncertain || o.orderPaymentStatus === 'PARTIALLY_REFUNDED'
              ? 'Confirm remaining quantity in eBay'
              : undefined,
        },
      ];
    });
    if (lines.length)
      orders.push({
        id: 'ebay:' + o.orderId,
        name: o.orderId,
        channel: 'ebay',
        placed: dateKey(o.creationDate),
        href: 'https://www.ebay.com/mesh/ord/details?orderid=' + encodeURIComponent(o.orderId),
        rush: lines.some((l) => isRush(l.title)),
        lines,
      });
  }
  return { orders, warnings };
}
