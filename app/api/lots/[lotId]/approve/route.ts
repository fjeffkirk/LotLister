import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import prisma from '../../../../../lib/prisma';
import { getUserEmail } from '../../../../../lib/auth';

const approveSchema = z.object({
  cardIds: z.array(z.string().uuid()).min(1).max(200),
  /** Optional: also copy suggestedPrice -> salePrice for selected rows that have no listing price yet. */
  applySuggestedPrices: z.boolean().optional(),
});

// POST /api/lots/[lotId]/approve - Approve selected ChatGPT-filled draft rows in one pass without approving the rest
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ lotId: string }> }
) {
  try {
    const userEmail = await getUserEmail();
    if (!userEmail) {
      return NextResponse.json({ success: false, error: 'Sign in required' }, { status: 401 });
    }
    const { lotId } = await params;
    const lot = await prisma.lot.findFirst({ where: { id: lotId, userEmail }, select: { id: true } });
    if (!lot) {
      return NextResponse.json({ success: false, error: 'Lot not found' }, { status: 404 });
    }
    const parsed = approveSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: parsed.error.errors[0]?.message || 'Invalid input' }, { status: 400 });
    }

    const { cardIds, applySuggestedPrices } = parsed.data;
    const cards = await prisma.cardItem.findMany({
      where: { id: { in: cardIds }, lotId },
      select: { id: true, salePrice: true, suggestedPrice: true },
    });

    await prisma.$transaction(
      cards.map((card) =>
        prisma.cardItem.update({
          where: { id: card.id },
          data: {
            needsReview: false,
            ...(applySuggestedPrices && card.salePrice === null && card.suggestedPrice !== null
              ? { salePrice: card.suggestedPrice }
              : {}),
          },
        })
      )
    );

    return NextResponse.json({ success: true, data: { approvedIds: cards.map((c) => c.id), approvedCount: cards.length } });
  } catch (error) {
    console.error('Failed to approve selected drafts:', error);
    return NextResponse.json({ success: false, error: 'Failed to approve selected cards' }, { status: 500 });
  }
}
