import { NextRequest, NextResponse } from 'next/server';
import { getUserEmail } from '../../../../../../lib/auth';
import { rotateCardPhotos } from '../../../../../../lib/card-rotation';
import { photoRotationInput } from '../../../../../../lib/photo-rotation-input';

export async function POST(request: NextRequest, { params }: { params: Promise<{ lotId: string }> }) {
  const email = await getUserEmail();
  if (!email) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json' ||
      request.headers.get('sec-fetch-site') === 'cross-site') {
    return NextResponse.json({ error: 'Use the photo editor in LotLister.' }, { status: 403 });
  }
  const { lotId } = await params;
  const body = await request.json().catch(() => null);
  const input = photoRotationInput.safeParse({ lotId, edits: body?.edits });
  if (!input.success) return NextResponse.json({ error: 'Check the photo selection and reload the lot.' }, { status: 400 });
  const data = await rotateCardPhotos(email, lotId, input.data.edits);
  return NextResponse.json(data);
}
