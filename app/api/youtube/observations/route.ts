import { NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { getUserEmail } from '../../../../lib/auth';
import { getPublicBaseUrl } from '../../../../lib/ebay';
import { observationAction } from '../../../../lib/youtube/actions';
import { YoutubeUserError } from '../../../../lib/youtube/types';

export const dynamic = 'force-dynamic';
export async function POST(request: NextRequest) {
  const account = await getUserEmail();
  const respond = (data: unknown, status = 200) =>
    NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
  if (!account) return respond({ error: 'Sign in to LotLister.' }, 401);
  const origin = request.headers.get('origin');
  if (
    !origin ||
    ![request.nextUrl.origin, getPublicBaseUrl(request.nextUrl.origin)].includes(origin) ||
    request.headers.get('content-type')?.split(';')[0] !== 'application/json'
  )
    return respond({ error: 'Use the LotLister dashboard.' }, 403);
  if (Number(request.headers.get('content-length')) > 1024 * 1024)
    return respond({ error: 'Import up to 1 MB.' }, 413);
  try {
    const raw = await request.text();
    if (raw.length > 1024 * 1024) return respond({ error: 'Import up to 1 MB.' }, 413);
    return respond({ data: await observationAction(account, JSON.parse(raw)) });
  } catch (error) {
    if (error instanceof YoutubeUserError) return respond({ error: error.message, code: error.code }, 400);
    if (error instanceof ZodError || error instanceof SyntaxError)
      return respond({ error: 'Check video, time window and field types.' }, 400);
    return respond(
      { error: 'Could not complete this analytics request. Check channel access or try again.' },
      500,
    );
  }
}
