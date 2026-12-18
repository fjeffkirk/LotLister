'use client';

import { useState } from 'react';

type Preview = {
  seller: string; eligible: number; excluded: number; previewId: string | null; comment: string;
  uncertainPreviouslyAttempted: number; alreadyOnEbay: number;
};
type Outcome = { orderLineId: string; status: string };
type Progress = { stopped: boolean; outcomes: Outcome[]; nextOffset: number | null };

async function request<T>(body: Record<string, unknown>): Promise<T> {
  const response = await fetch('/api/ebay/buyer-feedback', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || !result.success) throw new Error(result.error || 'LotLister could not confirm the request');
  return result.data as T;
}

export function EbayBuyerFeedback({ purchase = false }: { purchase?: boolean }) {
  const [batch, setBatch] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Record<string, number>>();
  const [error, setError] = useState('');

  async function preview() {
    setBusy(true); setError(''); setResult(undefined); setBatch(undefined);
    try { setBatch(await request<Preview>({ action: 'preview', purchase })); }
    catch (err) { setError(err instanceof Error ? err.message : 'Preview failed'); }
    finally { setBusy(false); }
  }

  async function apply() {
    if (!batch?.previewId || busy) return;
    setBusy(true); setError('');
    const counts: Record<string, number> = {};
    try {
      let offset: number | null = 0;
      while (offset !== null) {
        const progress: Progress = await request({ action: 'apply', purchase, previewId: batch.previewId, sellerApproved: true, offset });
        for (const row of progress.outcomes) counts[row.status] = (counts[row.status] ?? 0) + 1;
        setResult({ ...counts });
        if (progress.stopped) setError('Batch stopped after an unconfirmed eBay response. Check the result before starting another batch.');
        offset = progress.nextOffset;
      }
    } catch (err) {
      setError(`Batch stopped: ${err instanceof Error ? err.message : 'request not confirmed'}. Preview again to see what remains; uncertain attempts are not resent.`);
    } finally {
      setBatch(undefined); setBusy(false);
    }
  }

  const needsReview = (result?.held_for_review ?? 0) + (result?.unverified ?? 0) + (result?.transaction_check_failed ?? 0);
  return (
    <section id={purchase ? "ebay-purchase-feedback" : "ebay-buyer-feedback"} aria-label={purchase ? "eBay purchase feedback" : "eBay feedback for buyers"} className="mt-6 border-t border-white/10 pt-5 space-y-3">
      <div>
        <h3 className="font-semibold text-white">{purchase ? "Feedback on your eBay purchases" : "eBay feedback for your buyers"}</h3>
        <p className="mt-1 text-sm text-surface-400">{purchase ? 'Leave positive feedback and five-star ratings for sellers on purchases eBay verifies as delivered. Runs only when you ask.' : 'Leave positive feedback for buyers on completed orders still awaiting feedback. Runs only when you ask.'}</p>
      </div>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={preview}>{purchase ? 'Preview purchase feedback' : 'Preview feedback for buyers'}</button>
      {busy && <p role="status" className="text-sm text-surface-400">Checking with eBay…</p>}
      {batch && <div className="space-y-2 text-sm">
        <p role="status">{batch.eligible} eligible order {batch.eligible === 1 ? 'line' : 'lines'} for {batch.seller}.</p>
        {batch.uncertainPreviouslyAttempted > 0 && <p>{batch.uncertainPreviouslyAttempted} uncertain attempts held for review.</p>}
        {batch.alreadyOnEbay > 0 && <p>{batch.alreadyOnEbay} already have feedback from you on eBay.</p>}
        {batch.excluded > 0 && <p>{batch.excluded} entries skipped because they did not match this feedback direction.</p>}
        {batch.previewId && <>
          <p>Positive feedback: “{batch.comment}”</p>
          <button type="button" className="btn btn-primary" onClick={apply} disabled={busy}>Post positive feedback to {batch.eligible} order {batch.eligible === 1 ? 'line' : 'lines'}</button>
        </>}
      </div>}
      {result && <p role="status" className="text-sm">
        Posted: {result.posted ?? 0}. Already posted or no longer eligible: {(result.already_posted ?? 0) + (result.already_on_ebay ?? 0) + (result.no_longer_eligible ?? 0)}. Needs review: {needsReview}. Expired: {result.expired ?? 0}.
      </p>}
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    </section>
  );
}
