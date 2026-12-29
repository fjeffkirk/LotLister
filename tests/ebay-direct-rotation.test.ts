import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RAW_CONDITION_TYPE } from '../lib/card-fields';
import { DEFAULT_EXPORT_PROFILE } from '../lib/export-profile';
import { listLotOnEbay } from '../lib/ebay';

const db = vi.hoisted(() => ({
  ebayConnection: { findUnique: vi.fn() },
  cardItem: { update: vi.fn() },
  cardListingAttempt: { findFirst: vi.fn(), upsert: vi.fn(), update: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../lib/prisma', () => ({ default: db }));

const pg = new PGlite();
const request = vi.fn();
const now = new Date('2026-01-01T12:34:56.789Z');
type Options = Parameters<typeof listLotOnEbay>[0];
const card = {
  id: 'card', lotId: 'lot', updatedAt: now, salePrice: 12, title: 'Test card',
  year: 2025, name: 'Example Player', cardNumber: '12', category: 'Baseball',
  brand: 'Topps', setName: 'Topps Chrome', subsetParallel: 'Base',
  conditionType: RAW_CONDITION_TYPE, condition: 'Near mint or better',
  images: [{ originalPath: 'https://cdn.example.test/sample.jpg', sortOrder: 0 }],
} as Options['cards'][number];
const options: Options = {
  userEmail: 'seller@example.test', cards: [card], clientTzOffsetMinutes: 0,
  profile: { ...DEFAULT_EXPORT_PROFILE, id: 'profile', lotId: 'lot', createdAt: now, updatedAt: now },
  imageBaseUrl: 'https://example.test',
};
const attempts = db.cardListingAttempt;
const claim = { id: 'attempt', uuid: '0123456789abcdef0123456789abcdef' };
let inClaim = false;

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE "Lot" (id text PRIMARY KEY, "userEmail" text);
    CREATE TABLE "CardItem" (id text PRIMARY KEY, "lotId" text, "updatedAt" timestamp(3), "needsReview" boolean, "ebayItemId" text);
    INSERT INTO "Lot" VALUES ('lot','seller@example.test');
    INSERT INTO "CardItem" VALUES ('card','lot','2026-01-01 12:34:56.789',false,null);
  `);
}, 20000);
afterAll(async () => { await pg.close(); });

beforeEach(async () => {
  vi.resetAllMocks();
  for (const key of ['EBAY_APP_ID', 'EBAY_DEV_ID', 'EBAY_CERT_ID', 'EBAY_RU_NAME']) vi.stubEnv(key, 'test');
  vi.stubGlobal('fetch', request);
  await pg.exec('UPDATE "CardItem" SET "needsReview" = false, "ebayItemId" = null');
  db.ebayConnection.findUnique.mockResolvedValue({ accessToken: 'test', accessExpiresAt: new Date(Date.now() + 120_000) });
  db.$transaction.mockImplementation(async action => {
    if (Array.isArray(action)) return Promise.all(action);
    inClaim = true;
    try {
      return await pg.transaction(tx => action({
        cardListingAttempt: attempts,
        $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => (await tx.sql(sql, ...values)).rows,
      }));
    } finally { inClaim = false; }
  });
  attempts.findFirst.mockResolvedValue(null);
  attempts.upsert.mockResolvedValue(claim);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('direct eBay listing during draft photo corrections', () => {
  it('skips changed, foreign, pending-review and already-listed cards before AddItem', async () => {
    await listLotOnEbay({ ...options, cards: [{ ...card, updatedAt: new Date(0) }] });
    await listLotOnEbay({ ...options, userEmail: 'another@example.test' });
    await pg.exec('UPDATE "CardItem" SET "needsReview" = true');
    await listLotOnEbay(options);
    await pg.exec(`UPDATE "CardItem" SET "needsReview" = false, "ebayItemId" = 'listed'`);
    expect((await listLotOnEbay(options)).failedCount).toBe(1);
    expect(attempts.upsert).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('shares the in-progress guard with preview publishing', async () => {
    attempts.findFirst.mockResolvedValue({ id: 'other-claim' });
    expect((await listLotOnEbay(options)).failedCount).toBe(1);
    expect(attempts.findFirst.mock.calls[0][0].where).toMatchObject({
      cardId: card.id, marketplace: 'ebay', status: { in: expect.arrayContaining(['creating']) },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('commits the claim before sending and records both success updates together', async () => {
    request.mockImplementation(async (_, init) => {
      expect(inClaim).toBe(false);
      expect(attempts.upsert.mock.calls[0][0].create).toMatchObject({ cardId: 'card', status: 'creating' });
      expect(init.body).toContain('<UUID>' + claim.uuid + '</UUID>');
      return new Response('<Ack>Success</Ack><ItemID>12345</ItemID>');
    });
    expect((await listLotOnEbay(options)).listedCount).toBe(1);
    expect(attempts.update.mock.calls[0][0]).toMatchObject({ where: { id: claim.id }, data: { status: 'listed', listingId: '12345' } });
    expect(db.cardItem.update.mock.calls[0][0].data).toMatchObject({ ebayItemId: '12345', status: 'Exported' });
    expect(db.$transaction.mock.calls[1][0]).toHaveLength(2);
  });

  it('releases rejected attempts and preserves transport errors', async () => {
    request.mockResolvedValueOnce(new Response('<Ack>Failure</Ack>')).mockRejectedValueOnce(new Error('offline'));
    expect((await listLotOnEbay(options)).failedCount).toBe(1);
    await expect(listLotOnEbay(options)).rejects.toThrow('offline');
    expect(attempts.update.mock.calls.map(([args]) => args.data.status)).toEqual(['failed', 'failed']);
    expect(db.cardItem.update).not.toHaveBeenCalled();
  });
});
