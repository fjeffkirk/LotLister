import { createHmac, timingSafeEqual } from 'crypto';

/** Long edge in pixels. 1600 keeps a card number and print run readable; 2400 is for tiny serial stamps and slab labels. */
export const PHOTO_EDGE = { standard: 1600, high: 2400 } as const;
export type PhotoDetail = keyof typeof PHOTO_EDGE;
export const PHOTO_LINK_TTL_SECONDS = 10 * 60;

export type PhotoSide = 'front' | 'back' | 'extra';

export interface StoredPhoto {
  id: string;
  originalPath: string;
  sortOrder: number;
}

export interface OrderedPhoto {
  photoId: string;
  /** 1-based position in the order LotLister recorded at upload. */
  order: number;
  side: PhotoSide;
}

/** Same rule as the website's photo panel: first photo is the front, second the back. */
export function orderCardPhotos(images: StoredPhoto[]): { photos: OrderedPhoto[]; flags: string[] } {
  const sorted = [...images].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const photos = sorted.map((image, index) => ({
    photoId: image.id,
    order: index + 1,
    side: (index === 0 ? 'front' : index === 1 ? 'back' : 'extra') as PhotoSide,
  }));
  const flags: string[] = [];
  if (sorted.length === 0) flags.push('No photos. The front and back are both missing.');
  else if (sorted.length === 1) flags.push('Only one photo. It is treated as the front; the back is missing.');
  if (sorted.length > 2) flags.push(`Photos 3-${sorted.length} have no recorded side.`);
  if (sorted.length >= 2 && sorted[0].sortOrder === sorted[1].sortOrder) {
    flags.push('The first two photos share the same position, so which one is the front is uncertain.');
  }
  return { photos, flags };
}

/** Local uploads must sit in this lot's folder. Absolute https URLs come from PSA imports. */
export function photoSource(originalPath: string, lotId: string): { kind: 'local'; path: string } | { kind: 'remote'; url: string } | null {
  const path = originalPath.replace(/^data\//, '');
  if (/^https:\/\//i.test(path)) return { kind: 'remote', url: path };
  if (path.startsWith(`uploads/${lotId}/`) && !path.includes('..')) return { kind: 'local', path };
  return null;
}

interface PhotoTokenPayload {
  /** photo id */
  p: string;
  /** account id that owns the photo */
  a: string;
  /** expiry, seconds since epoch */
  e: number;
  d: PhotoDetail;
}

function sign(body: string, secret: string): string {
  return createHmac('sha256', `lotlister-mcp-photo:${secret}`).update(body).digest('base64url');
}

export function createPhotoToken(
  input: { photoId: string; accountId: string; detail: PhotoDetail },
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): { token: string; expiresAt: number } {
  const payload: PhotoTokenPayload = { p: input.photoId, a: input.accountId, e: nowSeconds + PHOTO_LINK_TTL_SECONDS, d: input.detail };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { token: `${body}.${sign(body, secret)}`, expiresAt: payload.e };
}

export function readPhotoToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): { photoId: string; accountId: string; detail: PhotoDetail } | null {
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(body, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<PhotoTokenPayload>;
    if (typeof payload.p !== 'string' || typeof payload.a !== 'string' || typeof payload.e !== 'number') return null;
    if (payload.e <= nowSeconds) return null;
    const detail: PhotoDetail = payload.d === 'high' ? 'high' : 'standard';
    return { photoId: payload.p, accountId: payload.a, detail };
  } catch {
    return null;
  }
}
