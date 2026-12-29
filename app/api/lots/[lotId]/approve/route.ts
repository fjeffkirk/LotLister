import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../../../../lib/prisma';
import { getUserEmail } from '../../../../../lib/auth';
import { DEFAULT_LISTING_TYPE } from '../../../../../lib/types';
import { APPROVAL_BATCH_SIZE, draftIssues, pendingDraft } from '../../../../../lib/draft-review';

const approveSchema = z.object({
  cardIds: z.array(z.string().uuid()).min(1).max(APPROVAL_BATCH_SIZE),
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
    const lot = await prisma.lot.findFirst({
      where: { id: lotId, userEmail },
      select: { exportProfile: { select: { listingType: true } } },
    });
    if (!lot) {
      return NextResponse.json({ success: false, error: 'Lot not found' }, { status: 404 });
    }
    const parsed = approveSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: parsed.error.errors[0]?.message || 'Invalid input' }, { status: 400 });
    }

    const { cardIds, applySuggestedPrices = false } = parsed.data;
    const listingType = lot.exportProfile?.listingType ?? DEFAULT_LISTING_TYPE;
    const cards = await prisma.cardItem.findMany({
      where: { id: { in: cardIds }, lotId },
      include: { images: { take: 1 } },
    });
    const eligible = cards.filter((card) => {
      if (!pendingDraft(card)) return false;
      const draft = applySuggestedPrices && card.salePrice === null
        ? { ...card, salePrice: card.suggestedPrice }
        : card;
      return !draftIssues(draft, listingType).some((issue) => issue.level === 'blocker');
    });

    // One version-checked write for the batch. RETURNING excludes any draft changed
    // or listed since validation, so the client can keep those rows open for review.
    const approved = eligible.length ? await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      UPDATE "CardItem" AS c
      SET "needsReview" = false, "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
          "salePrice" = CASE WHEN ${applySuggestedPrices} THEN COALESCE(c."salePrice", c."suggestedPrice")
                             ELSE c."salePrice" END
      FROM (VALUES ${Prisma.join(eligible.map(({ id, updatedAt }) =>
        Prisma.sql`(${id}, ${updatedAt.toISOString()}::timestamp)`
      ))}) AS reviewed(id, version),
      "Lot" AS l LEFT JOIN "ExportProfile" AS p ON p."lotId" = l.id
      WHERE c.id = reviewed.id AND c."updatedAt" = reviewed.version
        AND c."lotId" = l.id AND l.id = ${lotId} AND l."userEmail" = ${userEmail}
        AND COALESCE(p."listingType", ${DEFAULT_LISTING_TYPE}) = ${listingType}
        AND c."needsReview" AND c."ebayItemId" IS NULL AND c."etsyListingId" IS NULL
        AND EXISTS (SELECT 1 FROM "CardImage" WHERE "cardItemId" = c.id)
      RETURNING c.id
    `) : [];

    return NextResponse.json({ success: true, data: { approvedIds: approved.map((c) => c.id), approvedCount: approved.length } });
  } catch (error) {
    console.error('Failed to approve selected drafts:', error);
    return NextResponse.json({ success: false, error: 'Failed to approve selected cards' }, { status: 500 });
  }
}
