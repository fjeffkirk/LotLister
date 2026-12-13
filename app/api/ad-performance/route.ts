import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { canView, readPerformance } from '@/lib/ad-performance/sync';

export const dynamic = 'force-dynamic';
export async function GET() {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Sign in required.' }, { status: 401, headers });
    if (!canView(user))
      return NextResponse.json(
        { error: 'Reporting is restricted to the configured store owner.' },
        { status: 403, headers },
      );
    return NextResponse.json(await readPerformance(), { headers });
  } catch {
    return NextResponse.json(
      { error: 'Report storage is temporarily unavailable.' },
      { status: 503, headers },
    );
  }
}
