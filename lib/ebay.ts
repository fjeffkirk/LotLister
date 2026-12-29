/**
 * Production eBay seller integration.
 *
 * One developer app (App ID, Dev ID, Cert ID, RuName) is shared by this
 * LotLister install via server environment variables (EBAY_APP_ID,
 * EBAY_DEV_ID, EBAY_CERT_ID, EBAY_RU_NAME). Each person connects their own eBay account with OAuth,
 * and listings are created with the Trading API AddItem call — the same
 * fields the File Exchange CSV already uses.
 */

import { randomBytes } from 'node:crypto';
import { CardImage, CardItem, ExportProfile } from '@prisma/client';
import prisma from './prisma';
import { imagePathToEbayPicUrl, isAbsoluteImageUrl } from './imageUrls';
import { readItemSpecifics } from './card-drafts';
import { cardBestOffer } from './card-best-offer';
import { cardListingType, renderDescription } from './card-fields';
import type { EbayListEvent, EbayListQueueCard } from './list-progress';
import {
  ebayCardConditionValueId,
  ebayGradeValueId,
  ebayGraderValueId,
  ebayScheduleTimestamp,
  ebayShippingServiceCode,
  generateTitle,
} from './export-csv';
import { getCategoryEbayId, isPsaImportedCard, isSportsCategory, isTcgCategory } from './types';

const AUTH_URL = 'https://auth.ebay.com/oauth2/authorize';
const TOKEN_URL = 'https://api.ebay.com/identity/v1/oauth2/token';
const IDENTITY_URL = 'https://apiz.ebay.com/commerce/identity/v1/user/';
const TRADING_URL = 'https://api.ebay.com/ws/api.dll';
const TRADING_COMPAT_LEVEL = '1193';

export const EBAY_FULFILLMENT_READ_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly';

/** Trading API user token, identity, read-only orders, Inventory API price updates, and Finances API ad fees.
 * Asked for only on the sign-in screen. Token refresh must not send this list. */
export const EBAY_OAUTH_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
  EBAY_FULFILLMENT_READ_SCOPE,
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.finances',
];

export const EBAY_OAUTH_STATE_COOKIE = 'ebay_oauth_state';

export interface EbayCredentials {
  appId: string;
  devId: string;
  certId: string;
  ruName: string;
}

export interface EbayPublicStatus {
  configured: boolean;
  missingEnvVars: string[];
  connected: boolean;
  ebayUserId: string | null;
}

type CardWithImages = CardItem & { images: CardImage[] };

export interface EbayListCardResult {
  cardId: string;
  title: string;
  success: boolean;
  ebayItemId?: string;
  listingUrl?: string;
  error?: string;
}

export interface EbayListSummary {
  listedCount: number;
  failedCount: number;
  skippedNotReady: number;
  skippedAlreadyListed: number;
  remainingReady: number;
  results: EbayListCardResult[];
}

export type { EbayListEvent, EbayListQueueCard } from './list-progress';

export function getPublicBaseUrl(requestOrigin: string): string {
  const fromEnv = process.env.NEXT_PUBLIC_APP_URL?.trim();
  return (fromEnv || requestOrigin).replace(/\/$/, '');
}

/** eBay's servers must be able to download picture URLs. localhost and plain http will not work. */
export function isEbayReachableBase(base: string): boolean {
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
    return true;
  } catch {
    return false;
  }
}

const CREDENTIAL_ENV_VARS = {
  appId: 'EBAY_APP_ID',
  devId: 'EBAY_DEV_ID',
  certId: 'EBAY_CERT_ID',
  ruName: 'EBAY_RU_NAME',
} as const;

export async function getEbayCredentials(): Promise<EbayCredentials | null> {
  const appId = process.env.EBAY_APP_ID?.trim();
  const devId = process.env.EBAY_DEV_ID?.trim();
  const certId = process.env.EBAY_CERT_ID?.trim();
  const ruName = process.env.EBAY_RU_NAME?.trim();
  if (!appId || !devId || !certId || !ruName) return null;
  return { appId, devId, certId, ruName };
}

export function missingEbayEnvVars(): string[] {
  return Object.values(CREDENTIAL_ENV_VARS).filter((name) => !process.env[name]?.trim());
}

export async function getEbayPublicStatus(userEmail: string): Promise<EbayPublicStatus> {
  const connection = await prisma.ebayConnection.findUnique({ where: { userEmail } });
  const missingEnvVars = missingEbayEnvVars();

  return {
    configured: missingEnvVars.length === 0,
    missingEnvVars,
    connected: Boolean(connection),
    ebayUserId: connection?.ebayUsername ?? connection?.ebayUserId ?? null,
  };
}

export function buildEbayAuthorizeUrl(creds: EbayCredentials, state: string): string {
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_id', creds.appId);
  url.searchParams.set('redirect_uri', creds.ruName);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', EBAY_OAUTH_SCOPES.join(' '));
  url.searchParams.set('state', state);
  return url.toString();
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  token_type?: string;
}

async function requestEbayToken(creds: EbayCredentials, body: URLSearchParams): Promise<TokenResponse> {
  const basic = Buffer.from(`${creds.appId}:${creds.certId}`).toString('base64');
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const description =
      parsed && typeof parsed === 'object' && 'error_description' in parsed
        ? String((parsed as { error_description?: string }).error_description || '')
        : text.slice(0, 300);
    throw new Error(description || `eBay token request failed (${response.status})`);
  }

  const token = parsed as TokenResponse;
  if (!token?.access_token || !token.expires_in) {
    throw new Error('eBay did not return an access token');
  }
  return token;
}

export async function exchangeEbayAuthCode(creds: EbayCredentials, code: string): Promise<TokenResponse> {
  return requestEbayToken(
    creds,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: creds.ruName,
    })
  );
}

// No scope parameter: eBay then reuses exactly what the account consented to. Sending
// scopes added after that consent would make the refresh fail with invalid_scope.
async function refreshEbayAccessToken(creds: EbayCredentials, refreshToken: string): Promise<TokenResponse> {
  return requestEbayToken(
    creds,
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    })
  );
}

const appTokens = new Map<string, { token: string; expiresAt: number }>();
const DEFAULT_APP_SCOPE = 'https://api.ebay.com/oauth/api_scope';

/** Client-credentials token. Pass a scope when the call needs more than the base application scope. */
export async function getEbayApplicationToken(scope = DEFAULT_APP_SCOPE): Promise<string> {
  const cached = appTokens.get(scope);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const creds = await getEbayCredentials();
  if (!creds) {
    throw new Error(`eBay is not configured on the server. Missing: ${missingEbayEnvVars().join(', ')}`);
  }
  const token = await requestEbayToken(
    creds,
    new URLSearchParams({
      grant_type: 'client_credentials',
      scope,
    })
  );
  appTokens.set(scope, { token: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 });
  return token.access_token;
}

export interface EbayIdentity {
  userId: string | null;
  username: string | null;
}

export async function fetchEbayIdentity(accessToken: string): Promise<EbayIdentity> {
  try {
    const response = await fetch(IDENTITY_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    if (!response.ok) return { userId: null, username: null };
    const data = (await response.json()) as { username?: string; userId?: string };
    return { userId: data.userId || null, username: data.username || null };
  } catch {
    return { userId: null, username: null };
  }
}

export async function saveEbayConnection(
  userEmail: string,
  token: TokenResponse,
  identity: EbayIdentity | null
): Promise<void> {
  const existing = await prisma.ebayConnection.findUnique({ where: { userEmail } });
  const refreshToken = token.refresh_token || existing?.refreshToken;
  if (!refreshToken) {
    throw new Error('eBay did not return a refresh token');
  }

  await prisma.ebayConnection.upsert({
    where: { userEmail },
    create: {
      userEmail,
      accessToken: token.access_token,
      refreshToken,
      accessExpiresAt: new Date(Date.now() + token.expires_in * 1000),
      ebayUserId: identity?.userId ?? null,
      ebayUsername: identity?.username ?? null,
    },
    update: {
      accessToken: token.access_token,
      refreshToken,
      accessExpiresAt: new Date(Date.now() + token.expires_in * 1000),
      ebayUserId: identity?.userId ?? existing?.ebayUserId ?? null,
      ebayUsername: identity?.username ?? existing?.ebayUsername ?? null,
    },
  });
}

export async function getValidEbayAccessToken(userEmail: string): Promise<string> {
  const creds = await getEbayCredentials();
  if (!creds) {
    throw new Error(`eBay is not configured on the server. Missing: ${missingEbayEnvVars().join(', ')}`);
  }

  const connection = await prisma.ebayConnection.findUnique({ where: { userEmail } });
  if (!connection) {
    throw new Error('Your eBay session has ended. Sign out and sign in with eBay again.');
  }

  if (connection.accessExpiresAt.getTime() > Date.now() + 60_000) {
    return connection.accessToken;
  }

  const refreshed = await refreshEbayAccessToken(creds, connection.refreshToken);
  await saveEbayConnection(userEmail, refreshed, null);
  return refreshed.access_token;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function money(value: number): string {
  return value.toFixed(2);
}

/** eBay wants pounds plus leftover ounces, and calls package height PackageDepth. */
export function shippingPackageXml(profile: {
  packageWeightOz?: number | null;
  packageLengthIn?: number | null;
  packageWidthIn?: number | null;
  packageHeightIn?: number | null;
}): string {
  const oz = Number(profile.packageWeightOz);
  const length = Number(profile.packageLengthIn);
  const width = Number(profile.packageWidthIn);
  const height = Number(profile.packageHeightIn);
  if (![oz, length, width, height].every((value) => Number.isFinite(value) && value > 0)) return '';

  let pounds = Math.floor(oz / 16);
  let ounces = Math.round((oz - pounds * 16) * 10) / 10;
  if (ounces >= 16) {
    pounds += 1;
    ounces = 0;
  }
  const dim = (value: number) => String(Math.round(value * 100) / 100);

  return `<ShippingPackageDetails>
      <MeasurementUnit>English</MeasurementUnit>
      <WeightMajor unit="lbs">${pounds}</WeightMajor>
      <WeightMinor unit="oz">${ounces}</WeightMinor>
      <PackageLength unit="in">${dim(length)}</PackageLength>
      <PackageWidth unit="in">${dim(width)}</PackageWidth>
      <PackageDepth unit="in">${dim(height)}</PackageDepth>
    </ShippingPackageDetails>`;
}

function isCardGraded(card: CardItem): boolean {
  return card.conditionType === 'Graded: Professionally graded';
}

export function isCardReadyToList(card: CardWithImages): boolean {
  if (card.needsReview) return false;
  if (!card.images || card.images.length === 0) return false;
  if (!card.title?.trim()) return false;
  if (card.salePrice === null || card.salePrice === undefined) return false;
  if (card.year === null || card.year === undefined) return false;
  if (!card.conditionType?.trim()) return false;
  if (!card.category?.trim()) return false;
  if (!card.brand?.trim()) return false;
  if (!card.setName?.trim()) return false;
  if (!card.name?.trim()) return false;
  if (!card.cardNumber?.trim()) return false;
  if (!isPsaImportedCard(card) && !card.subsetParallel?.trim()) return false;

  if (isCardGraded(card)) {
    if (!card.grader?.trim()) return false;
    if (!card.grade?.trim()) return false;
  } else if (!card.condition?.trim()) {
    return false;
  }

  return true;
}

function aspectXml(name: string, value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value).trim();
  if (!text) return '';
  return `<NameValueList><Name>${xmlEscape(name)}</Name><Value>${xmlEscape(text)}</Value></NameValueList>`;
}

function pictureUrls(card: CardWithImages, imageBaseUrl: string): string[] {
  return card.images
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((image) => imagePathToEbayPicUrl(image.originalPath, imageBaseUrl))
    .filter((url) => /^https:\/\//i.test(url))
    .slice(0, 12);
}

function cardNeedsHostedImages(card: CardWithImages): boolean {
  return card.images.some((image) => image.originalPath && !isAbsoluteImageUrl(image.originalPath));
}

export interface CardListingSummary {
  title: string;
  categoryId: string;
  conditionId: string;
  conditionDescriptors: string[];
  conditionNotes: string | null;
  itemSpecifics: { name: string; values: string[] }[];
  pictures: string[];
  format: 'Auction' | 'BuyItNow';
  price: number;
  buyItNowPrice: number | null;
  quantity: number;
  duration: string;
  scheduledFor: string | null;
  location: string;
  postalCode: string;
  shipFrom: { city: string; state: string; postalCode: string };
  package: { weightOz: number; lengthIn: number; widthIn: number; heightIn: number };
  shipping: {
    service: string;
    serviceCode: string;
    cost: number;
    free: boolean;
    additionalItemCost: number | null;
    handlingDays: number;
  };
  returns: { accepted: boolean; days: number | null; paidBy: string; refund: string };
  /** Best Offer flag actually sent to eBay for this card. Auctions never send it. */
  bestOffer: boolean;
  bestOfferAutoAcceptPrice: number | null;
  bestOfferMinimumPrice: number | null;
}

interface BuiltItem {
  /** Full AddItem request. */
  xml: string;
  /** Contents of <Item>, for VerifyAddItem and a UUID-tagged AddItem. */
  itemXml: string;
  summary: CardListingSummary;
}

/** The card's eBay item specifics: derived from its fields, then overridden by its own itemSpecifics. */
export function cardItemSpecifics(card: CardWithImages): { name: string; values: string[] }[] {
  const cardCategory = card.category || '';
  const graded = isCardGraded(card);
  const sport = isSportsCategory(cardCategory) ? cardCategory : '';
  const game = isTcgCategory(cardCategory) ? cardCategory : '';
  const cardType = isSportsCategory(cardCategory)
    ? 'Sports Trading Card'
    : isTcgCategory(cardCategory)
      ? 'CCG Card'
      : 'Non-Sport Trading Card';
  const derived: [string, string | number | null | undefined][] = [
    ['Sport', sport],
    ['Game', game],
    ['Player/Athlete', isSportsCategory(cardCategory) ? card.name : ''],
    ['Card Name', card.name],
    ['Season', card.year],
    ['Year Manufactured', card.year],
    ['Manufacturer', card.brand],
    ['Set', card.setName],
    ['Parallel/Variety', card.subsetParallel],
    ['Features', card.subsetParallel],
    ['Team', isSportsCategory(cardCategory) ? card.team : ''],
    ['Card Number', card.cardNumber],
    ['Type', cardType],
    ['Graded', graded ? 'Yes' : 'No'],
    ['Autographed', 'No'],
  ];
  const specifics = new Map<string, { name: string; values: string[] }>();
  for (const [name, value] of derived) {
    const text = value === null || value === undefined ? '' : String(value).trim();
    if (text) specifics.set(name.toLowerCase(), { name, values: [text] });
  }
  for (const [name, values] of Object.entries(readItemSpecifics(card))) {
    if (values.length) specifics.set(name.toLowerCase(), { name, values });
  }
  return [...specifics.values()];
}

export function cardEbayCategoryId(card: CardWithImages, profile: { ebayCategory?: string | null }): string {
  if (card.ebayCategoryId?.trim()) return card.ebayCategoryId.trim();
  const cardCategory = card.category || '';
  return isSportsCategory(cardCategory) ? profile.ebayCategory || '261328' : getCategoryEbayId(cardCategory);
}

export function buildAddItemXml(
  card: CardWithImages,
  profile: ExportProfile,
  imageBaseUrl: string,
  scheduleIndex: number,
  clientTzOffsetMinutes: number,
  uuid?: string
): BuiltItem | { error: string } {
  const title = generateTitle(card).slice(0, 80);
  const graded = isCardGraded(card);
  const ebayCategory = cardEbayCategoryId(card, profile);

  const descriptors: string[] = [];
  const descriptorLabels: string[] = [];
  if (graded) {
    const gradeId = ebayGradeValueId(card.grade || '');
    if (!gradeId) {
      return { error: `Grade "${card.grade || ''}" is not an eBay grade` };
    }
    descriptors.push(
      `<ConditionDescriptor><Name>27501</Name><Value>${ebayGraderValueId(card.grader || '')}</Value></ConditionDescriptor>`
    );
    descriptors.push(
      `<ConditionDescriptor><Name>27502</Name><Value>${gradeId}</Value></ConditionDescriptor>`
    );
    descriptorLabels.push(`${card.grader || 'Graded'} ${card.grade || ''}`.trim());
    if (card.certNo?.trim()) {
      descriptors.push(
        `<ConditionDescriptor><Name>27503</Name><AdditionalInfo>${xmlEscape(card.certNo.trim())}</AdditionalInfo></ConditionDescriptor>`
      );
      descriptorLabels.push(`Cert ${card.certNo.trim()}`);
    }
  } else {
    descriptors.push(
      `<ConditionDescriptor><Name>40001</Name><Value>${ebayCardConditionValueId(card.condition || '')}</Value></ConditionDescriptor>`
    );
    if (card.condition?.trim()) descriptorLabels.push(card.condition.trim());
  }

  const specifics = cardItemSpecifics(card);
  const aspects = specifics
    .map((specific) => `<NameValueList><Name>${xmlEscape(specific.name)}</Name>${specific.values.map((value) => `<Value>${xmlEscape(value)}</Value>`).join('')}</NameValueList>`)
    .join('');

  const urls = pictureUrls(card, imageBaseUrl);
  if (urls.length === 0) {
    return { error: 'No public https photo URL for this card' };
  }

  const format = cardListingType(card, profile);
  const isAuction = format === 'Auction';
  const quantity = isAuction ? 1 : Math.max(1, Math.floor(card.quantity ?? 1));
  if (isAuction && (card.quantity ?? 1) > 1) {
    return { error: 'Auctions list exactly 1; switch this card to BuyItNow for quantity above 1' };
  }
  const startPrice = isAuction
    ? card.salePrice || profile.startPriceDefault
    : card.salePrice;
  if (startPrice === null || startPrice === undefined || Number(startPrice) <= 0) {
    return { error: 'Price is missing' };
  }

  const scheduleRaw = ebayScheduleTimestamp(profile, scheduleIndex, clientTzOffsetMinutes);
  const scheduleXml = scheduleRaw ? `<ScheduleTime>${scheduleRaw}.000Z</ScheduleTime>` : '';

  const location =
    [profile.itemLocationCity, profile.itemLocationState].filter(Boolean).join(', ') || 'United States';
  const postalCode = profile.itemLocationZip?.trim() || '';
  const shippingCode = ebayShippingServiceCode(profile.shippingService);
  const free = profile.freeShipping;
  const shippingCost = free ? '0.00' : money(profile.shippingCost);
  const additional =
    !free && profile.eachAdditionalItemCost > 0
      ? `<ShippingServiceAdditionalCost>${money(profile.eachAdditionalItemCost)}</ShippingServiceAdditionalCost>`
      : '';
  const packageXml = shippingPackageXml(profile);

  const storeCategory = profile.storeCategory?.trim();
  const storeXml =
    storeCategory && storeCategory !== '0' && /^\d+$/.test(storeCategory)
      ? `<Storefront><StoreCategoryID>${storeCategory}</StoreCategoryID></Storefront>`
      : '';

  const buyItNow =
    isAuction && profile.buyItNowPrice
      ? `<BuyItNowPrice currencyID="USD">${money(profile.buyItNowPrice)}</BuyItNowPrice>`
      : '';

  const terms = cardBestOffer(card, profile);
  const bestOffer = terms.bestOffer
    ? '<BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>'
    : '';
  const offerPrices: string[] = [];
  if (terms.bestOfferAutoAcceptPrice != null) {
    offerPrices.push(
      `<BestOfferAutoAcceptPrice currencyID="USD">${money(terms.bestOfferAutoAcceptPrice)}</BestOfferAutoAcceptPrice>`
    );
  }
  if (terms.bestOfferMinimumPrice != null) {
    offerPrices.push(
      `<MinimumBestOfferPrice currencyID="USD">${money(terms.bestOfferMinimumPrice)}</MinimumBestOfferPrice>`
    );
  }
  const listingDetails = offerPrices.length > 0 ? `<ListingDetails>${offerPrices.join('')}</ListingDetails>` : '';

  const conditionNotes = card.conditionNotes?.trim() || null;
  const conditionNotesXml = conditionNotes ? `<ConditionDescription>${xmlEscape(conditionNotes)}</ConditionDescription>` : '';
  const uuidXml = uuid ? `<UUID>${xmlEscape(uuid)}</UUID>` : '';

  const description = (renderDescription(card, title) || title).replace(/]]>/g, ']] >');
  const duration = isAuction ? `Days_${profile.durationDays}` : 'GTC';
  const listingType = isAuction ? 'Chinese' : 'FixedPriceItem';
  const returnsAccepted = profile.returnsAccepted ? 'ReturnsAccepted' : 'ReturnsNotAccepted';
  const refund = profile.refundMethod === 'Money Back' ? 'MoneyBack' : 'MoneyBackOrReplacement';
  const paidBy = profile.shippingCostPaidBy === 'Buyer' ? 'Buyer' : 'Seller';
  const conditionId = graded ? '2750' : '4000';

  const itemXml = `<Item>
    <Title>${xmlEscape(title)}</Title>
    <Description><![CDATA[${description}]]></Description>
    <PrimaryCategory><CategoryID>${xmlEscape(ebayCategory)}</CategoryID></PrimaryCategory>
    <Site>US</Site>
    <Country>US</Country>
    <Currency>USD</Currency>
    <SKU>${xmlEscape(card.id)}</SKU>
    ${uuidXml}
    <ConditionID>${conditionId}</ConditionID>
    ${conditionNotesXml}
    <ConditionDescriptors>${descriptors.join('')}</ConditionDescriptors>
    <ItemSpecifics>${aspects}</ItemSpecifics>
    <PictureDetails>${urls.map((url) => `<PictureURL>${xmlEscape(url)}</PictureURL>`).join('')}</PictureDetails>
    <ListingType>${listingType}</ListingType>
    <ListingDuration>${duration}</ListingDuration>
    <Quantity>${quantity}</Quantity>
    <StartPrice currencyID="USD">${money(Number(startPrice))}</StartPrice>
    ${buyItNow}
    ${bestOffer}
    ${listingDetails}
    ${profile.immediatePayment && (!isAuction || buyItNow) ? '<AutoPay>true</AutoPay>' : ''}
    ${scheduleXml}
    <Location>${xmlEscape(location)}</Location>
    ${postalCode ? `<PostalCode>${xmlEscape(postalCode)}</PostalCode>` : ''}
    <DispatchTimeMax>${profile.handlingTimeDays}</DispatchTimeMax>
    <ShippingDetails>
      <ShippingType>Flat</ShippingType>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>${xmlEscape(shippingCode)}</ShippingService>
        <ShippingServiceCost>${shippingCost}</ShippingServiceCost>
        ${free ? '<FreeShipping>true</FreeShipping>' : ''}
        ${additional}
      </ShippingServiceOptions>
    </ShippingDetails>
    ${packageXml}
    <ReturnPolicy>
      <ReturnsAcceptedOption>${returnsAccepted}</ReturnsAcceptedOption>
      <RefundOption>${refund}</RefundOption>
      <ReturnsWithinOption>Days_${profile.returnWindowDays}</ReturnsWithinOption>
      <ShippingCostPaidByOption>${paidBy}</ShippingCostPaidByOption>
    </ReturnPolicy>
    ${storeXml}
    <CategoryMappingAllowed>true</CategoryMappingAllowed>
  </Item>`;

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<AddItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  ${itemXml}
</AddItemRequest>`;

  const summary: CardListingSummary = {
    title,
    categoryId: ebayCategory,
    conditionId,
    conditionDescriptors: descriptorLabels,
    conditionNotes,
    itemSpecifics: specifics,
    pictures: urls,
    format,
    price: Number(Number(startPrice).toFixed(2)),
    buyItNowPrice: isAuction && profile.buyItNowPrice ? Number(profile.buyItNowPrice) : null,
    quantity,
    duration,
    scheduledFor: scheduleRaw ? `${scheduleRaw}.000Z` : null,
    location,
    postalCode,
    shipFrom: {
      city: profile.itemLocationCity?.trim() || '',
      state: profile.itemLocationState?.trim() || '',
      postalCode,
    },
    package: {
      weightOz: Number(profile.packageWeightOz),
      lengthIn: Number(profile.packageLengthIn),
      widthIn: Number(profile.packageWidthIn),
      heightIn: Number(profile.packageHeightIn),
    },
    shipping: {
      service: profile.shippingService,
      serviceCode: shippingCode,
      cost: free ? 0 : Number(profile.shippingCost),
      free,
      additionalItemCost: !free && profile.eachAdditionalItemCost > 0 ? Number(profile.eachAdditionalItemCost) : null,
      handlingDays: profile.handlingTimeDays,
    },
    returns: {
      accepted: profile.returnsAccepted,
      days: profile.returnsAccepted ? profile.returnWindowDays : null,
      paidBy,
      refund,
    },
    ...terms,
  };

  return { xml, itemXml, summary };
}

export function decodeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function tagText(xml: string, tag: string): string {
  return decodeXml(xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1]?.trim() ?? '');
}

function plainEbayText(value: string): string {
  return decodeXml(value)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Internal ids and HTML leftovers, not something a seller can act on. */
function isEbayInternalNote(value: string): boolean {
  if (!value) return true;
  if (/^LP_[A-Za-z0-9_]+$/.test(value)) return true;
  if (/^\d+$/.test(value)) return true;
  if (/^\(?e\d[\d-]*x?\)?$/i.test(value)) return true;
  return false;
}

/** eBay's own error code and the most specific text it sent. HTML and repeated policy lines are left out. */
function ebayErrorText(body: string): string {
  const code = tagText(body, 'ErrorCode');
  const longMessage = plainEbayText(tagText(body, 'LongMessage'));
  const shortMessage = plainEbayText(tagText(body, 'ShortMessage'));
  const named: string[] = [];
  for (const match of body.matchAll(/<ErrorParameters\b([^>]*)>([\s\S]*?)<\/ErrorParameters>/g)) {
    const value = plainEbayText(match[2].match(/<Value>([\s\S]*?)<\/Value>/)?.[1] ?? '');
    if (!value || isEbayInternalNote(value) || named.some((item) => item.toLowerCase() === value.toLowerCase())) continue;
    named.push(value);
  }

  const sentences = named.filter((value) => value.length > 80);
  const specifics = named.filter((value) => !sentences.includes(value));
  const headline = sentences[0] || longMessage || shortMessage || 'eBay rejected this listing and sent no message';
  const lines = [code ? `eBay error ${code}: ${headline}` : headline];
  const shortAlreadyShown =
    !shortMessage ||
    shortMessage === headline ||
    headline.startsWith(shortMessage) ||
    longMessage.startsWith(shortMessage) ||
    sentences.length > 0;
  if (!shortAlreadyShown) {
    lines.push(`eBay short message: ${shortMessage}`);
  }
  if (specifics.length > 0) lines.push(`eBay named: ${specifics.join(', ')}`);
  return lines.join('\n');
}

export function parseAddItemResponse(xml: string): { ok: boolean; itemId?: string; error?: string } {
  const ack = xml.match(/<Ack>([^<]+)<\/Ack>/)?.[1] ?? '';
  const itemId = xml.match(/<ItemID>([^<]+)<\/ItemID>/)?.[1];
  const messages: string[] = [];

  for (const block of xml.matchAll(/<Errors>([\s\S]*?)<\/Errors>/g)) {
    const body = block[1];
    const severity = body.match(/<SeverityCode>([^<]+)<\/SeverityCode>/)?.[1] ?? 'Error';
    if (severity === 'Warning') continue;
    messages.push(ebayErrorText(body));
  }

  if ((ack === 'Success' || ack === 'Warning') && itemId) {
    return { ok: true, itemId };
  }

  return {
    ok: false,
    error: messages.join('\n\n') || `eBay did not create a listing (Ack: ${ack || 'none'})`,
  };
}

/** Raw Trading API call. Returns the response XML and HTTP status. */
export async function tradingCall(
  creds: EbayCredentials,
  accessToken: string,
  callName: string,
  xml: string,
  timeoutMs?: number
): Promise<{ status: number; text: string }> {
  const response = await fetch(TRADING_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml',
      'X-EBAY-API-CALL-NAME': callName,
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': TRADING_COMPAT_LEVEL,
      'X-EBAY-API-IAF-TOKEN': accessToken,
      'X-EBAY-API-APP-NAME': creds.appId,
      'X-EBAY-API-DEV-NAME': creds.devId,
      'X-EBAY-API-CERT-NAME': creds.certId,
    },
    body: xml,
    cache: 'no-store',
    signal: timeoutMs == null ? undefined : AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, text: await response.text() };
}

export function parseVerifyAddItemResponse(xml: string): { ok: boolean; errors: string[]; warnings: string[] } {
  const ack = xml.match(/<Ack>([^<]+)<\/Ack>/)?.[1] ?? '';
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const block of xml.matchAll(/<Errors>([\s\S]*?)<\/Errors>/g)) {
    const body = block[1];
    const severity = body.match(/<SeverityCode>([^<]+)<\/SeverityCode>/)?.[1] ?? 'Error';
    const text = ebayErrorText(body);
    if (severity === 'Warning') warnings.push(text);
    else errors.push(text);
  }
  const ok = (ack === 'Success' || ack === 'Warning') && errors.length === 0;
  if (!ok && errors.length === 0) errors.push(`eBay verification failed (Ack: ${ack || 'none'})`);
  return { ok, errors, warnings };
}

/** Validates an AddItem payload with eBay Trading VerifyAddItem. Never creates a listing. */
export async function verifyEbayCardItem(
  creds: EbayCredentials,
  accessToken: string,
  itemXml: string
): Promise<{ ok: boolean; errors: string[]; warnings: string[] }> {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<VerifyAddItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  ${itemXml}
</VerifyAddItemRequest>`;
  const { status, text } = await tradingCall(creds, accessToken, 'VerifyAddItem', xml);
  if (!text.includes('<Ack>')) {
    return { ok: false, errors: [`eBay verification request failed (${status})`], warnings: [] };
  }
  return parseVerifyAddItemResponse(text);
}

/** Publishes one card via eBay Trading AddItem. */
export async function addEbayCardItem(
  creds: EbayCredentials,
  accessToken: string,
  xml: string
): Promise<{ ok: boolean; itemId?: string; error?: string }> {
  return addItem(creds, accessToken, xml);
}

async function addItem(
  creds: EbayCredentials,
  accessToken: string,
  xml: string
): Promise<{ ok: boolean; itemId?: string; error?: string }> {
  const { status, text } = await tradingCall(creds, accessToken, 'AddItem', xml);
  if (!text.includes('<Ack>')) {
    return { ok: false, error: `eBay request failed (${status})` };
  }
  return parseAddItemResponse(text);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function queueCard(card: CardWithImages, profile: ExportProfile): EbayListQueueCard {
  const auction = cardListingType(card, profile) === 'Auction';
  const raw = auction ? (card.salePrice ?? profile.startPriceDefault) : card.salePrice;
  const price = raw === null || raw === undefined ? null : Number(raw);
  return {
    cardId: card.id,
    title: generateTitle(card).slice(0, 80),
    format: auction ? 'Auction' : 'Buy Now',
    price: price !== null && Number.isFinite(price) ? price : null,
    category: card.category?.trim() || '',
  };
}

// Direct website listings have no preview. Reserve one attempt key per lot
// and card so retries reuse the same eBay UUID. Lock the same row as photo
// rotation and preview publishing only until the creating claim is visible.
async function claimDirectEbayListing(userEmail: string, card: CardWithImages) {
  const { id: cardId, lotId } = card;
  const previewId = `direct-ebay:${lotId}`;
  return prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM "CardItem" c JOIN "Lot" l ON l.id = c."lotId"
      WHERE c.id = ${cardId} AND c."lotId" = ${lotId} AND l."userEmail" = ${userEmail}
        AND c."updatedAt" = ${card.updatedAt.toISOString()}::timestamp
        AND NOT c."needsReview" AND c."ebayItemId" IS NULL FOR UPDATE OF c`;
    if (!locked.length) return null;
    const active = await tx.cardListingAttempt.findFirst({
      where: { cardId, marketplace: 'ebay', status: { in: ['creating', 'listed'] } },
      select: { id: true },
    });
    if (active) return null;
    return tx.cardListingAttempt.upsert({
      where: { previewId_cardId: { previewId, cardId } },
      create: { previewId, cardId, marketplace: 'ebay', uuid: randomBytes(16).toString('hex'), status: 'creating' },
      update: { status: 'creating', error: null },
      select: { id: true, uuid: true },
    });
  });
}

export async function listLotOnEbay(options: {
  userEmail: string;
  cards: CardWithImages[];
  profile: ExportProfile;
  imageBaseUrl: string;
  clientTzOffsetMinutes: number;
  onEvent?: (event: EbayListEvent) => void;
}): Promise<EbayListSummary> {
  const { userEmail, cards, profile, imageBaseUrl, clientTzOffsetMinutes, onEvent } = options;
  const sorted = cards.slice().sort((a, b) => a.sortOrder - b.sortOrder);

  let skippedNotReady = 0;
  let skippedAlreadyListed = 0;
  const ready: { card: CardWithImages; index: number }[] = [];

  sorted.forEach((card, index) => {
    if (card.ebayItemId) {
      skippedAlreadyListed += 1;
      return;
    }
    if (!isCardReadyToList(card)) {
      skippedNotReady += 1;
      return;
    }
    ready.push({ card, index });
  });

  if (ready.length === 0) {
    throw new Error(
      skippedAlreadyListed > 0 && skippedNotReady === 0
        ? 'Every ready card in this lot is already listed on eBay'
        : 'No cards are ready to list. Fill the required fields first.'
    );
  }

  const hosted = ready.some(({ card }) => cardNeedsHostedImages(card));
  if (hosted && !isEbayReachableBase(imageBaseUrl)) {
    throw new Error(
      'eBay has to download photos from a public https address. Set NEXT_PUBLIC_APP_URL to this site’s public URL. localhost will not work.'
    );
  }

  if (profile.scheduleMode === 'Scheduled') {
    const tooSoon = ready.some(({ index }) => {
      const raw = ebayScheduleTimestamp(profile, index, clientTzOffsetMinutes);
      if (!raw) return true;
      return new Date(`${raw}.000Z`).getTime() < Date.now() + 5 * 60 * 1000;
    });
    if (tooSoon) {
      throw new Error('Schedule time must be at least 5 minutes in the future. Update the date and time, then list again.');
    }
  }

  if (!profile.itemLocationCity?.trim() || !profile.itemLocationState?.trim() || !profile.itemLocationZip?.trim()) {
    throw new Error('Item location (city, state, and ZIP) is required before listing');
  }

  const creds = await getEbayCredentials();
  if (!creds) {
    throw new Error(`eBay is not configured on the server. Missing: ${missingEbayEnvVars().join(', ')}`);
  }
  const accessToken = await getValidEbayAccessToken(userEmail);

  const results: EbayListCardResult[] = [];

  onEvent?.({
    type: 'start',
    total: ready.length,
    skippedNotReady,
    skippedAlreadyListed,
    remainingReady: 0,
    cards: ready.map(({ card }) => queueCard(card, profile)),
  });

  for (let i = 0; i < ready.length; i++) {
    const { card, index } = ready[i];
    const title = generateTitle(card).slice(0, 80);
    onEvent?.({ type: 'sending', cardId: card.id, index: i + 1, total: ready.length });
    const claim = await claimDirectEbayListing(userEmail, card);
    if (!claim) {
      results.push({ cardId: card.id, title, success: false,
        error: 'Card changed or is already being listed. Refresh the lot and check its photos.' });
    } else {
      const markFailed = (error: string) => prisma.cardListingAttempt.update({
        where: { id: claim.id }, data: { status: 'failed', error },
      });
      let outcome: Awaited<ReturnType<typeof addItem>>;
      try {
        const built = buildAddItemXml(card, profile, imageBaseUrl, index, clientTzOffsetMinutes, claim.uuid);
        outcome = 'error' in built ? { ok: false, error: built.error } : await addItem(creds, accessToken, built.xml);
      } catch (error) {
        await markFailed('Could not confirm the listing with eBay.');
        throw error;
      }
      if (outcome.ok && outcome.itemId) {
        const listingUrl = `https://www.ebay.com/itm/${outcome.itemId}`;
        // If the local commit fails after eBay accepted, keep the claim in
        // place until reconciled instead of permitting rotation or a duplicate.
        await prisma.$transaction([
          prisma.cardListingAttempt.update({
            where: { id: claim.id },
            data: { status: 'listed', listingId: outcome.itemId, url: listingUrl, error: null },
          }),
          prisma.cardItem.update({
            where: { id: card.id },
            data: { ebayItemId: outcome.itemId, ebayListedAt: new Date(), status: 'Exported', listings: listingUrl },
          }),
        ]);
        results.push({
          cardId: card.id,
          title,
          success: true,
          ebayItemId: outcome.itemId,
          listingUrl,
        });
      } else {
        await markFailed(outcome.error || 'eBay rejected this listing');
        results.push({
          cardId: card.id,
          title,
          success: false,
          error: outcome.error || 'eBay rejected this listing',
        });
      }
    }

    const latest = results[results.length - 1];
    if (latest) {
      onEvent?.({ type: 'result', index: i + 1, total: ready.length, result: latest });
    }

    if (i < ready.length - 1) {
      await sleep(300);
    }
  }

  const listedCount = results.filter((result) => result.success).length;
  const summary: EbayListSummary = {
    listedCount,
    failedCount: results.length - listedCount,
    skippedNotReady,
    skippedAlreadyListed,
    remainingReady: 0,
    results,
  };
  onEvent?.({ type: 'done', summary });
  return summary;
}
