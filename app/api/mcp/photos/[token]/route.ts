import { NextRequest } from 'next/server';
import { readPhotoToken } from '../../../../../lib/card-photos';
import { findOwnedPhoto, renderCardPhoto } from '../../../../../lib/card-photos-server';
import { getSessionSecret } from '../../../../../lib/session';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ token: string }>;
}

// The ChatGPT widget runs on a sandbox origin we do not control. The signed token is the only credential.
const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
};

function denied(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), { status, headers: { ...HEADERS, 'Content-Type': 'application/json' } });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: { ...HEADERS, 'Access-Control-Allow-Methods': 'GET' } });
}

// GET /api/mcp/photos/[token] - One card photo for the LotLister ChatGPT widget. Links expire after 10 minutes.
export async function GET(_request: NextRequest, { params }: RouteParams): Promise<Response> {
  const secret = getSessionSecret();
  if (!secret) return denied(503, 'Photo links are not configured');
  const { token } = await params;
  const claim = readPhotoToken(token, secret);
  if (!claim) return denied(403, 'This photo link is invalid or expired');
  const photo = await findOwnedPhoto(claim.photoId, claim.accountId);
  if (!photo) return denied(404, 'Photo not found');
  try {
    const rendered = await renderCardPhoto(photo, photo.cardItem.lotId, claim.detail);
    return new Response(new Uint8Array(rendered.jpeg), {
      status: 200,
      headers: { ...HEADERS, 'Content-Type': 'image/jpeg', 'Content-Length': String(rendered.jpeg.length) },
    });
  } catch {
    return denied(404, 'Photo could not be read');
  }
}
