import sharp from 'sharp';
import prisma from './prisma';
import { withPhotoSlot } from './card-photo-queue';
import { resolveImagePath } from './storage';
import { loadRemoteImage } from './etsy-drafts';
import { PHOTO_EDGE, photoSource, type PhotoDetail } from './card-photos';

export interface RenderedPhoto {
  jpeg: Buffer;
  width: number;
  height: number;
}

/** One card photo, rotated upright and resized for reading. Never larger than the original. */
export async function renderCardPhoto(image: { originalPath: string }, lotId: string, detail: PhotoDetail): Promise<RenderedPhoto> {
  const source = photoSource(image.originalPath, lotId);
  if (!source) throw new Error('This photo is not stored in its lot');
  return withPhotoSlot(async () => {
    const input = source.kind === 'local' ? resolveImagePath(source.path) : (await loadRemoteImage(source.url)).bytes;
    const edge = PHOTO_EDGE[detail];
    const { data, info } = await sharp(input)
      .rotate()
      .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: detail === 'high' ? 90 : 85 })
      .toBuffer({ resolveWithObject: true });
    return { jpeg: data, width: info.width, height: info.height };
  });
}

/** The photo, only if it belongs to a card in a lot owned by this account. */
export async function findOwnedPhoto(photoId: string, accountId: string) {
  return prisma.cardImage.findFirst({
    where: { id: photoId, cardItem: { lot: { userEmail: accountId } } },
    select: { id: true, originalPath: true, cardItem: { select: { id: true, lotId: true } } },
  });
}
