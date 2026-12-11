import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getUserEmail } from '../../../../../../lib/auth';
import {
  approveCardListingPreview,
  dismissCardListingPreview,
} from '../../../../../../lib/card-listing-flow';

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve'),
    cardIds: z.array(z.string().uuid()).min(1).max(25),
  }),
  z.object({
    action: z.literal('dismiss'),
  }),
]);

// POST /api/lots/[lotId]/listing-previews/[previewId] - Server-recorded seller approval or dismissal of a preview
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ lotId: string; previewId: string }> }
) {
  try {
    const userEmail = await getUserEmail();
    if (!userEmail) {
      return NextResponse.json({ success: false, error: 'Sign in required' }, { status: 401 });
    }
    const { lotId, previewId } = await params;
    const parsed = actionSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: parsed.error.errors[0]?.message || 'Invalid request' }, { status: 400 });
    }

    if (parsed.data.action === 'dismiss') {
      await dismissCardListingPreview(userEmail, lotId, previewId);
      return NextResponse.json({ success: true, data: { previewId, status: 'dismissed' } });
    }

    const result = await approveCardListingPreview(userEmail, lotId, previewId, parsed.data.cardIds);
    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update listing preview';
    return NextResponse.json({ success: false, error: message }, { status: 400 });
  }
}
