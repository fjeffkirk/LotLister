import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../app/api/lots/[lotId]/approve/route';
import { APPROVAL_BATCH_SIZE } from '../lib/draft-review';

const mocks = vi.hoisted(() => ({
  email: vi.fn(), lot: vi.fn(), cards: vi.fn(), write: vi.fn(),
}));
vi.mock('../lib/auth', () => ({ getUserEmail: mocks.email }));
vi.mock('../lib/prisma', () => ({
  default: { lot: { findFirst: mocks.lot }, cardItem: { findMany: mocks.cards }, $queryRaw: mocks.write },
}));

let db: PGlite;
let ids: string[];
const seller = 'seller@example.test';

// Exercise the actual batch UPDATE and RETURNING on the project's PostgreSQL schema.
beforeAll(async () => {
  db = new PGlite({ parsers: { 1114: value => new Date(value.replace(' ', 'T') + 'Z') } });
  for (const migration of [
    '20260929000100_lotlister_tables', '20260929000200_card_listing_type', '20261001000000_etsy_connection',
    '20261211160000_card_review_gate', '20261211200000_card_listing_flow',
  ]) {
    await db.exec(readFileSync(`prisma/migrations/${migration}/migration.sql`, 'utf8'));
  }
  await db.query(`INSERT INTO "Lot" (id, name, "userEmail", "updatedAt") VALUES ('lot', 'Test', $1, now())`, [seller]);
}, 30000);

afterAll(async () => { await db.close(); });

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.email.mockResolvedValue(seller);
  mocks.lot.mockResolvedValue({ exportProfile: null });
  mocks.cards.mockImplementation(async ({ where }) => (await db.query(`
    SELECT c.*, (SELECT COALESCE(json_agg(i), '[]') FROM "CardImage" i WHERE i."cardItemId" = c.id) AS images
    FROM "CardItem" c WHERE c."lotId" = $1 AND c.id = ANY($2::text[])
  `, [where.lotId, where.id.in])).rows);
  mocks.write.mockImplementation(async (query: Prisma.Sql) => (await db.query(query.text, query.values)).rows);
  await db.exec(`
    DELETE FROM "CardItem";
    INSERT INTO "CardItem" (id, "lotId", "sortOrder", "updatedAt", title, "salePrice", "suggestedPrice",
      category, year, brand, "setName", name, "cardNumber", "subsetParallel", condition, description, "needsReview")
    SELECT md5(i::text)::uuid::text, 'lot', i, '2026-12-20 10:30:00.123', '2025 Topps Chrome Alex Doe #5',
      5, 5, 'Baseball', 2025, 'Topps', 'Chrome', 'Alex Doe', '5', 'Base',
      'Near mint or better: Comparable to a fresh pack', 'Front and back shown.', true
    FROM generate_series(1, 125) i;
    INSERT INTO "CardImage" (id, "cardItemId", "originalPath", "thumbPath", filename)
    SELECT id, id, 'front.jpg', 'thumb.jpg', 'front.jpg' FROM "CardItem";
  `);
  ids = (await db.query<{ id: string }>('SELECT id FROM "CardItem" ORDER BY "sortOrder"')).rows.map(row => row.id);
});

function approve(cardIds: string[], applySuggestedPrices?: boolean) {
  const request = new NextRequest('http://localhost/api/lots/lot/approve', {
    method: 'POST', body: JSON.stringify({ cardIds, applySuggestedPrices }),
  });
  return POST(request, { params: Promise.resolve({ lotId: 'lot' }) });
}

async function approved(cardIds: string[], applySuggestedPrices?: boolean) {
  const response = await approve(cardIds, applySuggestedPrices);
  expect(response.status).toBe(200);
  return (await response.json()).data;
}

describe('draft approval', () => {
  it('checks sign-in, ownership and batch size before reading cards', async () => {
    mocks.email.mockResolvedValueOnce(null);
    expect((await approve(ids)).status).toBe(401);
    mocks.lot.mockResolvedValueOnce(null);
    expect((await approve(ids)).status).toBe(404);
    expect(mocks.lot).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'lot', userEmail: seller } }));
    expect((await approve([])).status).toBe(400);
    expect((await approve(Array(APPROVAL_BATCH_SIZE + 1).fill(ids[0]))).status).toBe(400);
    expect(mocks.cards).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('approves a single warning and leaves all other cards pending', async () => {
    await db.exec('UPDATE "CardItem" SET "suggestedPrice" = NULL WHERE "sortOrder" = 1');
    expect(await approved([ids[0]])).toEqual({ approvedIds: [ids[0]], approvedCount: 1 });
    expect((await db.query('SELECT id FROM "CardItem" WHERE NOT "needsReview"')).rows).toEqual([{ id: ids[0] }]);
    expect((await approved([ids[0]])).approvedCount).toBe(0);
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });

  it('uses one write for a large lot, skipping blockers, listed cards and previously approved cards', async () => {
    await db.exec(`
      UPDATE "CardItem" SET condition = '' WHERE "sortOrder" = 1;
      UPDATE "CardItem" SET "ebayItemId" = 'listed' WHERE "sortOrder" = 2;
      UPDATE "CardItem" SET "etsyListingId" = 'listed' WHERE "sortOrder" = 3;
      UPDATE "CardItem" SET "needsReview" = false WHERE "sortOrder" = 4;
      UPDATE "CardItem" SET description = NULL WHERE "sortOrder" = 5;
      DELETE FROM "CardImage" WHERE "cardItemId" IN (SELECT id FROM "CardItem" WHERE "sortOrder" = 6);
      UPDATE "CardItem" SET quantity = 2, "listingType" = 'Auction' WHERE "sortOrder" = 7;
      UPDATE "CardItem" SET quantity = 2 WHERE "sortOrder" = 8;
    `);
    const result = await approved(ids);
    expect(result.approvedCount).toBe(118);
    expect(new Set(result.approvedIds)).toEqual(new Set(ids.slice(7)));
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });

  it('fills a blank price only on request and never replaces a manual price', async () => {
    await db.exec(`
      UPDATE "CardItem" SET "salePrice" = NULL WHERE "sortOrder" = 1;
      UPDATE "CardItem" SET "salePrice" = 12 WHERE "sortOrder" = 2;
    `);
    expect((await approved([ids[0]])).approvedCount).toBe(0);
    expect((await approved(ids.slice(0, 2), true)).approvedCount).toBe(2);
    expect((await db.query('SELECT "salePrice" FROM "CardItem" WHERE NOT "needsReview" ORDER BY "sortOrder"')).rows)
      .toEqual([{ salePrice: 5 }, { salePrice: 12 }]);
  });

  it('returns only the rows actually updated if a card changes after validation', async () => {
    mocks.write.mockImplementationOnce(async (query: Prisma.Sql) => {
      await db.exec(`
        UPDATE "CardItem" SET "updatedAt" = now(), "salePrice" = 25 WHERE "sortOrder" = 1;
        UPDATE "CardItem" SET "etsyListingId" = 'listed' WHERE "sortOrder" = 2;
      `);
      return (await db.query(query.text, query.values)).rows;
    });
    expect(await approved(ids.slice(0, 3))).toEqual({ approvedIds: [ids[2]], approvedCount: 1 });
    expect((await db.query('SELECT id FROM "CardItem" WHERE NOT "needsReview"')).rows).toEqual([{ id: ids[2] }]);
  });
});
