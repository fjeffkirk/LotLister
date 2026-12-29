import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardRotationEdit } from '../lib/card-rotation';
import type { UploadResult } from '../lib/storage';

const db = vi.hoisted(() => ({
  cardItem: { findFirst: vi.fn(), updateMany: vi.fn() },
  cardListingAttempt: { findFirst: vi.fn() },
  cardImage: { updateMany: vi.fn() },
  $transaction: vi.fn(),
}));
const mocks = vi.hoisted(() => ({ invalidate: vi.fn(), download: vi.fn() }));
vi.mock('../lib/prisma', () => ({ default: db }));
vi.mock('../lib/card-listing-flow', () => ({ invalidateCardPreviews: mocks.invalidate }));
vi.mock('../lib/etsy-drafts', () => ({ loadRemoteImage: mocks.download }));

const owner = 'seller@example.test';
const lot = 'lot';
const front = { id: 'front', originalPath: 'data/uploads/lot/front.png', sortOrder: 0 };
const back = { id: 'back', originalPath: 'uploads/lot/back.png', sortOrder: 1 };
const initial = { updatedAt: new Date(0), status: 'Draft', ebayItemId: null, etsyListingId: null, reviewNotes: null, images: [front, back] };
const edit: CardRotationEdit = { cardId: 'card', expectedVersion: initial.updatedAt.toISOString(), photos: [{ photoId: front.id, degrees: 90 }] };
let dir: string;
let rotate: typeof import('../lib/card-rotation').rotateCardPhotos;
let resolve: typeof import('../lib/storage').resolveImagePath;
let original: Buffer;

// A landscape image with four distinct corners, including the outermost pixels.
const pixels = Buffer.from(Array.from({ length: 400 * 240 }, (_, i) =>
  (i % 400 < 200 ? (i < 48000 ? [255, 0, 0] : [0, 0, 255]) : (i < 48000 ? [0, 255, 0] : [255, 255, 0]))
).flat());
const scan = () => sharp(pixels, { raw: { width: 400, height: 240, channels: 3 } });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lotlister-rotation-'));
  vi.stubEnv('UPLOAD_DIR', dir);
  ({ rotateCardPhotos: rotate } = await import('../lib/card-rotation'));
  ({ resolveImagePath: resolve } = await import('../lib/storage'));
  await mkdir(join(dir, lot));
  original = await scan().png().toBuffer();
  await writeFile(resolve(front.originalPath), original);
  await writeFile(resolve(back.originalPath), original);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.resetAllMocks();
  db.cardItem.findFirst.mockResolvedValue(initial);
  db.cardItem.updateMany.mockResolvedValue({ count: 1 });
  db.cardImage.updateMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation(fn => fn(db));
});

async function geometry(path: string) {
  const { data, info: { width, height } } = await sharp(await readFile(resolve(path))).raw().toBuffer({ resolveWithObject: true });
  const corners = [0, width - 1, width * (height - 1), width * height - 1].map(i =>
    [...data.subarray(3 * i, 3 * i + 3)].map(value => Number(value > 128)).join(''));
  return { width, height, corners };
}

function output(index = 0): UploadResult {
  return db.cardImage.updateMany.mock.calls[index][0].data;
}

describe('photo rotation', () => {
  it('keeps a detail read waiting until a concurrent rotation fails, then lets it finish', async () => {
    const { renderCardPhoto } = await import('../lib/card-photos-server');
    const source = { ...front, originalPath: 'https://example.test/rotate.png' };
    const detail = { originalPath: 'https://example.test/detail.png' };
    db.cardItem.findFirst.mockResolvedValueOnce({ ...initial, images: [source] });

    let started!: () => void;
    const rotating = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    mocks.download.mockImplementationOnce(async () => {
      started();
      await hold;
      throw new Error('Rotation source unavailable');
    }).mockResolvedValueOnce({ bytes: original });

    const rotation = rotate(owner, lot, [edit]);
    await rotating;
    const read = renderCardPhoto(detail, lot, 'high');
    // Let the read reach the shared queue before releasing the rotation.
    await new Promise<void>(resolve => setImmediate(resolve));
    const downloadsWhileRotating = mocks.download.mock.calls.length;
    release();
    const [{ results }, rendered] = await Promise.all([rotation, read]);

    expect(downloadsWhileRotating).toBe(1);
    expect(mocks.download.mock.calls).toEqual([[source.originalPath], [detail.originalPath]]);
    expect(results[0]).toMatchObject({ cardId: edit.cardId, status: 'error' });
    expect(rendered).toMatchObject({ width: 400, height: 240 });
  });

  it('rotates the full scan clockwise and produces the same uncropped thumbnail', async () => {
    const { results } = await rotate(owner, lot, [edit]);
    expect(results[0]).toMatchObject({ status: 'saved', cardId: 'card' });
    const { originalPath, thumbPath } = output();
    const corners = ['001', '100', '110', '010'];
    expect(await geometry(originalPath)).toEqual({ width: 240, height: 400, corners });
    expect(await geometry(thumbPath)).toEqual({ width: 120, height: 200, corners });
    expect(await readFile(resolve(front.originalPath))).toEqual(original);
    expect(db.cardItem.findFirst.mock.calls[0][0].where).toEqual({ id: 'card', lotId: lot, lot: { userEmail: owner } });
    expect(db.cardImage.updateMany.mock.calls[0][0].where).toEqual({ ...front, cardItemId: 'card' });
    expect(db.cardItem.updateMany.mock.calls[0][0].data).toEqual({
      updatedAt: new Date(results[0].version!), needsReview: true, reviewNotes: null,
    });
    expect(mocks.invalidate).toHaveBeenCalledWith(lot, ['card'], db);
  });

  it('applies the requested turn after all EXIF orientations, including mirrored photos', async () => {
    for (let orientation = 1; orientation <= 8; orientation++) {
      const bytes = await scan().withMetadata({ orientation }).jpeg().toBuffer();
      mocks.download.mockResolvedValueOnce({ bytes });
      db.cardItem.findFirst.mockResolvedValueOnce({ ...initial, images: [{ ...front, originalPath: 'https://example.test/scan.jpg' }] });
      expect((await rotate(owner, lot, [edit])).results[0].status).toBe('saved');
      const expected = 'uploads/lot/expected.jpg';
      await sharp(await sharp(bytes).rotate().png().toBuffer()).rotate(90).jpeg().toFile(resolve(expected));
      expect(await geometry(output(orientation - 1).originalPath), 'EXIF ' + orientation).toEqual(await geometry(expected));
    }
  });

  it('uses the original on every turn, caching remote bytes and avoiding cumulative JPEG artifacts', async () => {
    mocks.download.mockResolvedValue({ bytes: original });
    let originalPath = 'https://example.test/scan.png';
    let expectedVersion = edit.expectedVersion;
    const paths = new Set<string>();
    for (let i = 0; i < 5; i++) {
      db.cardItem.findFirst.mockResolvedValueOnce({
        ...initial, updatedAt: new Date(expectedVersion), images: [{ ...front, originalPath }],
      });
      const result = (await rotate(owner, lot, [{ ...edit, expectedVersion }])).results[0];
      expect(result.status).toBe('saved');
      expect(result.version).not.toBe(expectedVersion);
      expectedVersion = result.version!;
      originalPath = output(i).originalPath;
      paths.add(originalPath);
    }
    expect(paths.size).toBe(5);
    expect(mocks.download).toHaveBeenCalledTimes(1);
    expect((await geometry(output(3).originalPath)).corners).toEqual(['100', '010', '001', '110']);
    expect(await readFile(resolve(output(4).originalPath))).toEqual(await readFile(resolve(output().originalPath)));
  });

  it('checks versions, listing state, duplicate turns, foreign paths and photo membership before changing the card', async () => {
    for (const card of [
      null, { ...initial, updatedAt: new Date(1) }, { ...initial, status: 'Exported' },
      { ...initial, ebayItemId: 'ebay' }, { ...initial, etsyListingId: 'etsy' },
      { ...initial, images: [back] },
      { ...initial, images: [{ ...front, originalPath: 'uploads/foreign/front.png' }] },
      { ...initial, images: [{ ...front, originalPath: 'uploads/lot/../foreign/front.png' }] },
    ]) {
      db.cardItem.findFirst.mockResolvedValueOnce(card);
      expect((await rotate(owner, lot, [edit])).results[0].status).toBe('error');
    }
    for (const photos of [[], [...edit.photos, ...edit.photos], [{ photoId: 'front', degrees: 45 as 90 }]]) {
      expect((await rotate(owner, lot, [{ ...edit, photos }])).results[0].status).toBe('error');
    }
    await expect(rotate(owner, lot, Array(21).fill(edit))).rejects.toThrow(/20/);
    await expect(rotate(owner, lot, [edit, edit])).rejects.toThrow(/only once/);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('discards staged outputs on a conflicting edit, claim or unavailable second photo', async () => {
    const before = await readdir(dir, { recursive: true });
    db.cardItem.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await rotate(owner, lot, [edit])).results[0]).toMatchObject({ status: 'error', error: expect.stringMatching(/changed/) });
    db.cardListingAttempt.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'publish' });
    expect((await rotate(owner, lot, [edit])).results[0]).toMatchObject({ status: 'error', error: expect.stringMatching(/publishing/) });
    db.cardItem.findFirst.mockResolvedValueOnce({ ...initial, images: [front, { ...back, originalPath: 'uploads/lot/missing.png' }] });
    const both = { ...edit, photos: [...edit.photos, { photoId: 'back', degrees: 180 as const }] };
    expect((await rotate(owner, lot, [both])).results[0].status).toBe('error');
    expect(db.cardImage.updateMany).not.toHaveBeenCalled();
    const photos = (files: string[]) => files.filter(file => file.endsWith('.jpg')).sort();
    expect(photos(await readdir(dir, { recursive: true }))).toEqual(photos(before));
  });

  it.each([
    ['90° left and the back 180°', 270, 180, true],
    ['90° right and the back 90° left', 90, 270, true],
    ['90° right', 90, null, true],
    ['90° left and the back 180°', 90, 180, false],
    ['90° right and the back 90° left', 90, null, false],
  ] as const)('only clears matching instructions for %s (front %i, back %s)', async (instruction, degrees, backTurn, fixed) => {
    const other = [{ field: 'photos', reason: 'Check for glare.' }, { field: 'condition', reason: 'Check the edge.' }];
    const notes = {
      aiValues: { title: 'Saved title' }, extra: true,
      uncertain: [{ field: 'photos', reason: 'Front photo is sideways. Rotate it ' + instruction + ' before listing.' }, ...other],
    };
    db.cardItem.findFirst.mockResolvedValueOnce({ ...initial, reviewNotes: JSON.stringify(notes) });
    const photos: CardRotationEdit['photos'] = [{ photoId: 'front', degrees }];
    if (backTurn) photos.push({ photoId: 'back', degrees: backTurn });
    expect((await rotate(owner, lot, [{ ...edit, photos }])).results[0].status).toBe('saved');
    const pending = backTurn ? 'Front photo is sideways. Rotate it 180° before listing.'
      : 'Back photo is sideways. Rotate it 90° left before listing.';
    const uncertain = fixed ? other : [{ field: 'photos', reason: pending }, ...other];
    expect(JSON.parse(db.cardItem.updateMany.mock.calls[0][0].data.reviewNotes)).toEqual({ ...notes, uncertain });
  });
});
