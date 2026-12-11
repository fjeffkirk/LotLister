import { NextRequest, NextResponse } from 'next/server';
import prisma from '../../../../../lib/prisma';
import { getUserEmail } from '../../../../../lib/auth';

// GET /api/lots/[lotId]/listing-previews - List active ChatGPT publish previews for this lot
export async function GET(
  _request: NextRequest,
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

    const previews = await prisma.cardListingPreview.findMany({
      where: {
        lotId,
        userEmail,
        status: { in: ['previewed', 'approved'] },
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    return NextResponse.json({
      success: true,
      data: previews.map((p) => ({
        previewId: p.id,
        lotId: p.lotId,
        marketplace: p.marketplace,
        status: p.status,
        items: p.items,
        approvedAt: p.approvedAt?.toISOString() ?? null,
        approvedIds: Array.isArray(p.approvedIds) ? p.approvedIds : [],
        createdAt: p.createdAt.toISOString(),
        expiresAt: p.expiresAt.toISOString(),
      })),
    });
  } catch (error) {
    console.error('Failed to load listing previews:', error);
    return NextResponse.json({ success: false, error: 'Failed to load listing previews' }, { status: 500 });
  }
}
