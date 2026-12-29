import { spawn, type ChildProcess, execSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RAW_CONDITION_TYPE } from '../lib/card-fields';

const port = 55441;
const databaseUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?pgbouncer=true`;
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = databaseUrl;
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'listing-profile-test-secret-0123456789';

let server: ChildProcess | undefined;
let uploads: string;

function waitForPort(target: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const socket = net.connect(target, '127.0.0.1');
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error(`Postgres did not listen on ${target}`));
        else setTimeout(tryOnce, 300);
      });
    };
    tryOnce();
  });
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: true,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });
    let output = '';
    child.stdout?.on('data', (chunk) => { output += String(chunk); });
    child.stderr?.on('data', (chunk) => { output += String(chunk); });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(output || `${command} exited ${code}`))));
  });
}

beforeAll(async () => {
  uploads = await mkdtemp(join(tmpdir(), 'lotlister-db-'));
  vi.stubEnv('UPLOAD_DIR', uploads);
  server = spawn(
    'npx',
    ['-y', '-p', '@electric-sql/pglite-socket', '-p', '@electric-sql/pglite', 'pglite-server', '--db=memory://', '--port', String(port), '--host', '127.0.0.1', '--max-connections', '4'],
    { shell: true, stdio: 'ignore' }
  );
  await waitForPort(port, 40000);
  await run('npx', ['prisma', 'migrate', 'deploy']);
}, 60000);

afterAll(async () => {
  const { default: prisma } = await import('../lib/prisma');
  await prisma.$disconnect();
  if (server?.pid) {
    try { execSync(`taskkill /PID ${server.pid} /T /F`, { stdio: 'ignore' }); } catch { /* already exited */ }
  }
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  vi.unstubAllEnvs();
  if (uploads) await rm(uploads, { recursive: true, force: true });
});

describe('card photo changes during a mock publish', () => {
  it('blocks a claimed card and rejects a rotated later card before sending it', async () => {
    const { default: prisma } = await import('../lib/prisma');
    const { rotateCardPhotos } = await import('../lib/card-rotation');
    const { publishApprovedCardListings } = await import('../lib/card-listing-flow');
    const seller = 'rotation@example.test';
    const lot = await prisma.lot.create({ data: { name: 'Rotation', userEmail: seller } });
    const bytes = await sharp({ create: { width: 128, height: 80, channels: 3, background: 'blue' } }).png().toBuffer();
    await mkdir(join(uploads, lot.id));
    await writeFile(join(uploads, lot.id, 'a.png'), bytes);
    const path = 'uploads/' + lot.id + '/a.png';
    const create = () => prisma.cardItem.create({
      data: { lotId: lot.id, title: 'Custom title', salePrice: 18,
        images: { create: { filename: 'a.png', originalPath: path, thumbPath: path } } },
      include: { images: true },
    });
    // Clones can share the original file, but their draft and image rows are independent.
    const first = await create();
    const second = await create();
    const preview = await prisma.cardListingPreview.create({
      data: {
        id: lot.id, lotId: lot.id, userEmail: seller, marketplace: 'etsy', profileVersion: 'unsaved',
        status: 'approved', approvedAt: new Date(), approvedIds: [first.id, second.id],
        expiresAt: new Date(Date.now() + 60000),
        items: [first, second].map(card => ({ cardId: card.id, version: card.updatedAt.toISOString(), title: card.title })),
      },
    });
    const edits = [first, second].map(card => ({
      cardId: card.id, expectedVersion: card.updatedAt.toISOString(),
      photos: [{ photoId: card.images[0].id, degrees: 90 as const }],
    }));
    const foreign = await rotateCardPhotos('other@example.test', lot.id, edits);
    expect(foreign.results.map(r => r.status)).toEqual(['error', 'error']);
    const rotate = vi.fn(() => rotateCardPhotos(seller, lot.id, edits));
    const sent: string[] = [];
    const outcome = await publishApprovedCardListings(seller, preview.id, {
      deps: { publishEtsy: async card => {
        sent.push(card.id);
        await rotate();
        return { listingId: 'test', listingUrl: 'https://example.test/test', photosUploaded: 1 };
      } },
    });
    expect(sent).toEqual([first.id]);
    expect(outcome.results.map(r => r.status)).toEqual(['listed', 'stale']);
    const { results } = await rotate.mock.results[0].value;
    expect(results[0]).toMatchObject({ status: 'error', error: expect.stringMatching(/publishing/) });
    const changed = await prisma.cardItem.findUniqueOrThrow({ where: { id: second.id }, include: { images: true } });
    expect(results[1]).toEqual({ cardId: second.id, status: 'saved', version: changed.updatedAt.toISOString() });
    expect(changed).toMatchObject({ needsReview: true, title: second.title, salePrice: second.salePrice });
    expect(changed.images[0].originalPath).not.toBe(path);
    expect(changed.images[0].thumbPath).not.toBe(path);
    expect((await prisma.cardListingPreview.findUniqueOrThrow({ where: { id: preview.id } })).approvedIds).toEqual([first.id]);
    expect((await prisma.cardImage.findUniqueOrThrow({ where: { id: first.images[0].id } })).originalPath).toBe(path);
    expect((await rotateCardPhotos(seller, lot.id, edits)).results.map(r => r.status)).toEqual(['error', 'error']);
  }, 30000);
});

describe('disposable lot listing profile', () => {
  it('saves, reads back, previews, and blocks stale, cross-account, and old approvals', async () => {
    const { default: prisma } = await import('../lib/prisma');
    const { dispatchMcp } = await import('../lib/mcp/protocol');
    await import('../lib/mcp/tools');
    const { previewCardListings, publishApprovedCardListings, approveCardListingPreview } = await import('../lib/card-listing-flow');

    const seller = 'listing-profile-seller@test.local';
    const other = 'listing-profile-other@test.local';
    const lot = await prisma.lot.create({
      data: { name: 'Disposable listing profile lot', userEmail: seller },
    });
    const card = await prisma.cardItem.create({
      data: {
        lotId: lot.id,
        title: '2024 Topps Chrome Update Paul Skenes #USC1',
        salePrice: 19.99,
        year: 2024,
        category: 'Baseball',
        brand: 'Topps',
        setName: 'Chrome Update',
        name: 'Paul Skenes',
        cardNumber: 'USC1',
        subsetParallel: 'Base',
        conditionType: RAW_CONDITION_TYPE,
        condition: 'Near mint or better: Comparable to a fresh pack',
        description: 'Disposable preview card',
        needsReview: true,
        images: {
          create: [{
            originalPath: 'https://cdn.example.com/front.jpg',
            thumbPath: 'https://cdn.example.com/front.jpg',
            filename: 'front.jpg',
            sortOrder: 0,
          }],
        },
      },
    });

    const sellerCtx = {
      accountId: seller,
      scopes: ['lotlister.read', 'lotlister.drafts'] as ('lotlister.read' | 'lotlister.drafts')[],
      clientId: 'chatgpt',
    };
    const text = (response: { body: Record<string, unknown> | null }) =>
      JSON.parse(((response.body?.result as { content: { text: string }[] }).content)[0].text);

    const before = text(await dispatchMcp({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'lots_listing_profile_get', arguments: { lotId: lot.id } },
    }, sellerCtx));
    expect(before.saved).toBe(false);
    expect(before.settings.listingType).toEqual({ value: 'BuyItNow', source: 'fallback' });
    expect(before.version).toBe('unsaved');
    expect(before.settings.itemLocationCity).toEqual({ value: 'Castle Hayne', source: 'fallback' });
    expect(before.settings.itemLocationState).toEqual({ value: 'NC', source: 'fallback' });
    expect(before.settings.itemLocationZip).toEqual({ value: '28429', source: 'fallback' });
    expect(before.settings.shippingCost).toEqual({ value: 3.99, source: 'fallback' });
    expect(before.settings.handlingTimeDays.source).toBe('fallback');

    const otherRead = await dispatchMcp({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'lots_listing_profile_get', arguments: { lotId: lot.id } },
    }, { ...sellerCtx, accountId: other });
    expect((otherRead.body?.result as { isError: boolean }).isError).toBe(true);

    const readOnlyWrite = await dispatchMcp({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'lots_listing_profile_update',
        arguments: { lotId: lot.id, expectedVersion: 'unsaved', patch: { listingType: 'BuyItNow' } },
      },
    }, { ...sellerCtx, scopes: ['lotlister.read'] });
    expect((readOnlyWrite.body?.result as { isError: boolean }).isError).toBe(true);

    const patch = {
      listingType: 'BuyItNow',
      freeShipping: false,
      shippingService: 'USPS Ground Advantage',
      shippingCost: 3.99,
      packageLengthIn: 7,
      packageWidthIn: 5,
      packageHeightIn: 2,
      packageWeightOz: 5,
      itemLocationCity: 'Austin',
      itemLocationState: 'TX',
      itemLocationZip: '78701',
      bestOfferEnabled: true,
    };
    const saved = text(await dispatchMcp({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'lots_listing_profile_update', arguments: { lotId: lot.id, expectedVersion: 'unsaved', patch } },
    }, sellerCtx));
    expect(saved.status).toBe('saved');
    expect(saved.published).toBe(false);
    expect(saved.settings.listingType).toEqual({ value: 'BuyItNow', source: 'saved' });
    expect(saved.settings.shippingCost).toEqual({ value: 3.99, source: 'saved' });
    expect(saved.settings.packageWeightOz).toEqual({ value: 5, source: 'saved' });
    expect(saved.settings.bestOfferEnabled).toEqual({ value: true, source: 'saved' });
    expect(saved.settings.handlingTimeDays).toEqual({ value: 3, source: 'saved' });
    expect(saved.settings.eachAdditionalItemCost).toEqual({ value: 1.49, source: 'saved' });
    expect(saved.settings.bestOfferAutoAcceptPrice).toEqual({ value: null, source: 'saved' });
    expect(saved.settings.bestOfferMinimumPrice).toEqual({ value: null, source: 'saved' });

    const reread = text(await dispatchMcp({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'lots_listing_profile_get', arguments: { lotId: lot.id } },
    }, sellerCtx));
    expect(reread.version).toBe(saved.version);
    expect(reread.settings.itemLocationZip.value).toBe('78701');

    await prisma.exportProfile.update({ where: { lotId: lot.id }, data: { scheduleMode: 'Immediate' } });
    const scheduled = text(await dispatchMcp({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'lots_listing_profile_get', arguments: { lotId: lot.id } },
    }, sellerCtx));

    const stale = text(await dispatchMcp({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'lots_listing_profile_update', arguments: { lotId: lot.id, expectedVersion: 'unsaved', patch: { shippingCost: 9 } } },
    }, sellerCtx));
    expect(stale.status).toBe('conflict');

    const cardAfter = await prisma.cardItem.findUniqueOrThrow({ where: { id: card.id } });
    expect(cardAfter.title).toBe('2024 Topps Chrome Update Paul Skenes #USC1');
    expect(cardAfter.salePrice).toBe(19.99);
    expect(cardAfter.needsReview).toBe(true);

    await prisma.cardItem.update({ where: { id: card.id }, data: { needsReview: false } });
    const preview = await previewCardListings(seller, lot.id, 'ebay', [card.id], {
      origin: 'https://lotlister.example.com',
      deps: {
        assumeConnected: true,
        imageBaseUrl: 'https://lotlister.example.com',
        verifyEbay: async () => ({ ok: true, errors: [], warnings: [] }),
      },
    });
    expect(preview.published).toBe(false);
    expect(preview.readyCount).toBe(1);
    const payload = preview.items[0].payload as {
      shipping: { service: string; cost: number };
      package: { lengthIn: number; widthIn: number; heightIn: number; weightOz: number };
      shipFrom: { city: string; state: string; postalCode: string };
      bestOffer: boolean;
      bestOfferAutoAcceptPrice: number | null;
      bestOfferMinimumPrice: number | null;
      price: number;
      title: string;
    };
    expect(payload.shipping).toMatchObject({ service: 'USPS Ground Advantage', cost: 3.99 });
    expect(payload.package).toEqual({ lengthIn: 7, widthIn: 5, heightIn: 2, weightOz: 5 });
    expect(payload.shipFrom).toEqual({ city: 'Austin', state: 'TX', postalCode: '78701' });
    expect(payload.bestOffer).toBe(true);
    expect(payload.bestOfferAutoAcceptPrice).toBeNull();
    expect(payload.bestOfferMinimumPrice).toBe(17);
    expect(payload.price).toBe(19.99);
    expect(payload.title).toContain('Topps Chrome Update');

    const lotView = text(await dispatchMcp({
      jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'lots_get', arguments: { lotId: lot.id } },
    }, sellerCtx));
    expect(lotView.cards[0].ebayOfferTerms).toEqual({
      bestOffer: true, bestOfferMinimumPrice: 17, bestOfferAutoAcceptPrice: null,
    });

    // A previously approved preview with different terms must not reach AddItem.
    const staleItems = [{ ...preview.items[0], payload: { ...payload, bestOfferMinimumPrice: null } }];
    const setItems = (items: object[]) => prisma.cardListingPreview.update({
      where: { id: preview.previewId }, data: { items },
    });
    await setItems(staleItems);
    await expect(approveCardListingPreview(seller, lot.id, preview.previewId, [card.id])).rejects.toThrow(/Best Offer/);
    await setItems(preview.items);
    await approveCardListingPreview(seller, lot.id, preview.previewId, [card.id]);
    await setItems(staleItems);
    let sent = false;
    const outcome = await publishApprovedCardListings(seller, preview.previewId, {
      deps: { assumeConnected: true, addEbay: async () => { sent = true; return { ok: false }; } },
    });
    expect(sent).toBe(false);
    expect(outcome.results[0]).toMatchObject({ status: 'stale', error: expect.stringContaining('Best Offer') });
    await setItems(preview.items);
    const changed = text(await dispatchMcp({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: {
        name: 'lots_listing_profile_update',
        arguments: { lotId: lot.id, expectedVersion: scheduled.version, patch: { shippingCost: 4.5 } },
      },
    }, sellerCtx));
    expect(changed.status).toBe('saved');

    const stored = await prisma.cardListingPreview.findUniqueOrThrow({ where: { id: preview.previewId } });
    expect(stored.status).toBe('dismissed');
    await expect(publishApprovedCardListings(seller, preview.previewId, {
      deps: { assumeConnected: true, addEbay: async () => ({ ok: true, itemId: 'SHOULD-NOT-LIST' }) },
    })).rejects.toThrow(/not approved|Listing settings changed/i);

    const cardFinal = await prisma.cardItem.findUniqueOrThrow({ where: { id: card.id } });
    expect(cardFinal.salePrice).toBe(19.99);
    expect(cardFinal.title).toBe(cardAfter.title);
    expect(cardFinal.needsReview).toBe(false);
    const images = await prisma.cardImage.count({ where: { cardItemId: card.id } });
    expect(images).toBe(1);
  }, 30000);
});

describe('manual listing and batched review', () => {
  it('groups lot checks and separates pending seller review from blocking settings', async () => {
    const { default: prisma } = await import('../lib/prisma');
    const { dispatchMcp } = await import('../lib/mcp/protocol');
    await import('../lib/mcp/tools');
    const accountId = 'batch-review@test.local';
    const a = await prisma.lot.create({ data: { name: 'Draft lot', userEmail: accountId } });
    const b = await prisma.lot.create({ data: { name: 'Second lot', userEmail: accountId } });
    const other = await prisma.lot.create({ data: { name: 'Private lot', userEmail: 'other@test.local' } });
    const inherited = await prisma.exportProfile.create({ data: { lotId: a.id, scheduleMode: 'Scheduled', scheduleDate: null, scheduleTime: null } });
    expect(inherited.listingType).toBe('BuyItNow');
    expect(inherited.bestOfferEnabled).toBe(true);
    expect(inherited.templateName).toBe('Card listings');
    const context = { accountId, scopes: ['lotlister.read', 'lotlister.drafts'] as ('lotlister.read' | 'lotlister.drafts')[], clientId: 'chatgpt' };
    const call = async (name: string, args: object) => {
      const result = await dispatchMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, context);
      const body = result.body?.result as { isError?: boolean; content: { text: string }[] };
      return { error: body.isError, data: body.isError ? null : JSON.parse(body.content[0].text) };
    };
    const before = (await call('lots_review_preflight', { lotIds: [a.id, b.id], expectedProfile: { scheduleMode: 'Immediate' } })).data;
    expect(before.lots[0].settingsBlockers).toEqual(expect.arrayContaining([expect.stringMatching(/Scheduled launch/)]));
    expect(before.lots[1].settingsBlockers).toEqual(['No saved eBay card-lot listing profile']);
    expect(before.canPublish).toBe(false);
    const version = (await call('lots_listing_profile_get', { lotId: a.id })).data.version;
    const after = (await call('lots_listing_profile_update', { lotId: a.id, expectedVersion: version, patch: { scheduleMode: 'Immediate' } })).data;
    expect(after.status).toBe('saved');
    expect(after.published).toBe(false);
    const final = (await call('lots_review_preflight', { lotIds: [a.id], expectedProfile: { scheduleMode: 'Immediate' } })).data;
    expect(final.lots[0].settingsBlockers).toEqual([]);
    expect(final.lots[0].profileDifferences).toEqual([]);
    expect((await call('lots_review_preflight', { lotIds: [a.id, other.id] })).error).toBe(true);
  });
});
