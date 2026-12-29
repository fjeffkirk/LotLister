import { suggestedTurns } from './photo-suggestions';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import prisma from './prisma';
import { cardVersion } from './card-drafts';
import { withPhotoSlot } from './card-photo-queue';
import { invalidateCardPreviews } from './card-listing-flow';
import { photoSource, type StoredPhoto } from './card-photos';
import { loadRemoteImage } from './etsy-drafts';
import { ensureDirectories, resolveImagePath, type UploadResult } from './storage';

export const MAX_ROTATION_CARDS = 20;

export interface CardRotationEdit {
  cardId: string;
  expectedVersion: string;
  photos: { photoId: string; degrees: 90 | 180 | 270 }[];
}

type Result = { cardId: string; status: 'saved' | 'error'; version?: string; error?: string };
class RotationError extends Error {}
const stale = 'This card changed. Reload it and check the photos before retrying.';
const locked = 'Cannot rotate photos on a listed card or while publishing.';

// Every output gets a fresh immutable URL. The directory identifies the original,
// never a previous JPEG. Both local sources and cached remote sources stay in the lot.
function localSource(path: string, lotId: string) {
  const relative = path.slice(('uploads/' + lotId + '/').length);
  const rotated = /^rotations\/([^/]+)\/(0|90|180|270)-[0-9a-f-]{36}\.jpg$/.exec(relative);
  const name = rotated?.[1] ?? relative;
  if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === '.' || name.includes('..')) {
    throw new RotationError('Invalid photo path in this lot.');
  }
  return { name, angle: Number(rotated?.[2] ?? 0) };
}

async function preparePhoto(lotId: string, photo: StoredPhoto, degrees: number, created: string[]): Promise<UploadResult> {
  const source = photoSource(photo.originalPath, lotId);
  if (!source) throw new RotationError('This photo is not stored in its lot.');
  const root = 'uploads/' + lotId + '/';
  const { name, angle } = source.kind === 'local'
    ? localSource(source.path, lotId)
    : { name: randomUUID() + '.source', angle: 0 };
  const input = resolveImagePath(root + name);
  await ensureDirectories(lotId);
  if (source.kind === 'remote') {
    const { bytes } = await loadRemoteImage(source.url);
    await fs.writeFile(input, bytes, { flag: 'wx' });
    created.push(input);
  }

  const turn = (angle + degrees) % 360;
  const directory = root + 'rotations/' + name;
  const filename = turn + '-' + randomUUID() + '.jpg';
  const originalPath = directory + '/' + filename;
  const thumbPath = root + 'thumbs/thumb_' + filename;
  const full = resolveImagePath(originalPath);
  const thumb = resolveImagePath(thumbPath);
  // libvips on Windows cannot open long paths even when Node can.
  const image = sharp(process.platform === 'win32' && input.length >= 260 ? await fs.readFile(input) : input);
  const { orientation = 1, pages = 1 } = await image.metadata();
  if (pages > 1) throw new RotationError('Only single-frame photos can be rotated.');
  // Sharp 0.33 cannot chain EXIF auto-rotation and another angle. Mirror first,
  // then compose the EXIF turn with the requested clockwise turns in one pass.
  const exifAngle = [0, 0, 0, 180, 180, 270, 90, 90, 270][orientation] ?? 0;
  const mirrored = [2, 4, 5, 7].includes(orientation);
  await fs.mkdir(resolveImagePath(directory), { recursive: true });
  const jpeg = await image.flop(mirrored).rotate((exifAngle + turn) % 360)
    .flatten({ background: 'white' }).jpeg({ quality: 94, chromaSubsampling: '4:4:4' }).toBuffer();
  const thumbnail = await sharp(jpeg).resize(200, 200, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  await fs.writeFile(full, jpeg, { flag: 'wx' });
  created.push(full);
  await fs.writeFile(thumb, thumbnail, { flag: 'wx' });
  created.push(thumb);
  return { originalPath, thumbPath, filename };
}

// Recalculate outstanding turns relative to the new scans. A partial save must
// never suggest the same turn again. Preserve all other review notes.
function correctedNotes(raw: string | null, images: StoredPhoto[], edits: CardRotationEdit['photos']) {
  if (!raw) return raw;
  let notes;
  try { notes = JSON.parse(raw); } catch { return raw; }
  if (!Array.isArray(notes?.uncertain)) return raw;
  let changed = false;
  const remaining = notes.uncertain.flatMap((note: { field: string; reason: string }) => {
    const turns = suggestedTurns(note, images);
    if (!turns.some(t => edits.some(e => e.photoId === t.photoId))) return [note];
    changed = true;
    return turns.flatMap(turn => {
      const applied = edits.find(e => e.photoId === turn.photoId)?.degrees ?? 0;
      const delta = (turn.degrees - applied + 360) % 360;
      if (!delta) return [];
      const side = turn.photoId === images[0].id ? 'Front' : 'Back';
      const angle = delta === 90 ? '90° right' : delta === 270 ? '90° left' : '180°';
      return [{ ...note, reason: side + ' photo is sideways. Rotate it ' + angle + ' before listing.' }];
    });
  });
  return changed ? JSON.stringify({ ...notes, uncertain: remaining }) : raw;
}

async function rotateOne(accountId: string, lotId: string, edit: CardRotationEdit, created: string[]) {
  const { cardId, photos } = edit;
  if (!cardId || !photos?.length || new Set(photos.map(p => p.photoId)).size !== photos.length
    || photos.some(p => !p.photoId || ![90, 180, 270].includes(p.degrees))) {
    throw new RotationError('Choose distinct photos and rotate each by 90, 180 or 270 degrees.');
  }
  const scope = { id: cardId, lotId, lot: { userEmail: accountId } };
  const card = await prisma.cardItem.findFirst({
    where: scope,
    select: {
      updatedAt: true, status: true, ebayItemId: true, etsyListingId: true, reviewNotes: true,
      images: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, originalPath: true, sortOrder: true } },
    },
  });
  if (!card) throw new RotationError('Card not found in this lot.');
  if (edit.expectedVersion !== cardVersion(card)) throw new RotationError(stale);
  const editable = ['Draft', 'Ready'];
  const attempt = { where: { cardId, status: { in: ['creating', 'listed'] } }, select: { id: true } };
  if (!editable.includes(card.status) || card.ebayItemId || card.etsyListingId || await prisma.cardListingAttempt.findFirst(attempt)) {
    throw new RotationError(locked);
  }
  const targets = photos.map(({ photoId, degrees }) => {
    const image = card.images.find(img => img.id === photoId);
    if (!image) throw new RotationError('Photo not found on this card.');
    return { image, degrees };
  });

  // Stage sequentially to limit Sharp memory usage. No I/O while holding the card lock.
  const changes: { image: StoredPhoto; data: UploadResult }[] = [];
  for (const { image, degrees } of targets) {
    const data = await withPhotoSlot(() => preparePhoto(lotId, image, degrees, created));
    changes.push({ image, data });
  }

  return prisma.$transaction(async tx => {
    const updatedAt = new Date(Math.max(Date.now(), card.updatedAt.getTime() + 1));
    const changed = await tx.cardItem.updateMany({
      where: { ...scope, updatedAt: card.updatedAt, status: { in: editable }, ebayItemId: null, etsyListingId: null },
      data: { updatedAt, needsReview: true, reviewNotes: correctedNotes(card.reviewNotes, card.images, photos) },
    });
    if (changed.count !== 1) throw new RotationError(stale);
    // Publish claims lock the same row. Check again after acquiring that lock.
    if (await tx.cardListingAttempt.findFirst(attempt)) throw new RotationError(locked);
    for (const { image, data } of changes) {
      const saved = await tx.cardImage.updateMany({ where: { ...image, cardItemId: cardId }, data });
      if (saved.count !== 1) throw new RotationError(stale);
    }
    await invalidateCardPreviews(lotId, [cardId], tx);
    return cardVersion({ updatedAt });
  });
}

/** Each card commits separately. Callers supply clockwise turns relative to the current display. */
export async function rotateCardPhotos(accountId: string, lotId: string, edits: CardRotationEdit[]): Promise<{ results: Result[] }> {
  if (!accountId || !lotId || !/^[\w-]+$/.test(lotId)) throw new Error('Lot not found');
  if (!edits.length || edits.length > MAX_ROTATION_CARDS) throw new Error('Send between 1 and 20 cards per call');
  if (new Set(edits.map(edit => edit.cardId)).size !== edits.length) throw new Error('Each card can appear only once per call');

  const results: Result[] = [];
  for (const edit of edits) {
    const created: string[] = [];
    try {
      const version = await rotateOne(accountId, lotId, edit, created);
      results.push({ cardId: edit.cardId, status: 'saved', version });
    } catch (error) {
      // Prior files may still be in use by cloned cards or external links.
      await Promise.all(created.map(file => fs.unlink(file).catch(() => {})));
      results.push({ cardId: edit.cardId, status: 'error', error: error instanceof RotationError
        ? error.message : 'Could not rotate this photo. Check that the image is available and try again.' });
    }
  }
  return { results };
}
