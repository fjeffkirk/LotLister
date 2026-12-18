import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUser } from '../../../../lib/auth';
import { buyerFeedbackApplyTool, buyerFeedbackPreviewTool, purchaseFeedbackApplyTool, purchaseFeedbackPreviewTool } from '../../../../lib/mcp/tools/ebay-buyer-feedback';

export const runtime = 'nodejs';
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), purchase: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('apply'), purchase: z.boolean().optional(), previewId: z.string(), sellerApproved: z.literal(true), offset: z.number().int().optional() }).strict(),
]);

export async function POST(request: Request) {
  const origin = request.headers.get('origin');
  const expected = new URL(process.env.NEXT_PUBLIC_APP_URL || request.url).origin;
  if (origin !== expected || !request.headers.get('content-type')?.startsWith('application/json')) {
    return NextResponse.json({ success: false, error: 'Same-origin request required' }, { status: 403 });
  }
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ success: false, error: 'Sign into LotLister first' }, { status: 401 });
  try {
    const { action, purchase, ...args } = requestSchema.parse(await request.json());
    const ctx = { accountId: user.accountId, scopes: [] };
    const tool = action === 'preview' ? (purchase ? purchaseFeedbackPreviewTool : buyerFeedbackPreviewTool) : (purchase ? purchaseFeedbackApplyTool : buyerFeedbackApplyTool);
    return NextResponse.json({ success: true, data: await tool.handler(ctx, args) });
  } catch (error) {
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message.slice(0, 350) : 'Feedback request not confirmed' }, { status: 400 });
  }
}
