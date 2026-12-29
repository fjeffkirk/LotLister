'use client';

import { useEffect, useState } from 'react';

interface PreviewItem {
  cardId: string;
  row: number;
  version: string;
  title: string;
  ready: boolean;
  blockers: string[];
  warnings: string[];
  payload: Record<string, unknown> | null;
}

export interface ActiveListingPreview {
  previewId: string;
  lotId: string;
  marketplace: 'ebay' | 'etsy';
  status: 'previewed' | 'approved' | 'dismissed';
  items: PreviewItem[];
  approvedAt: string | null;
  approvedIds: string[];
  createdAt: string;
  expiresAt: string;
}

interface CardReviewPanelProps {
  lotId: string;
  highlightPreviewId?: string | null;
  notify: (message: string) => void;
}

export default function CardReviewPanel({
  lotId,
  highlightPreviewId,
  notify,
}: CardReviewPanelProps) {
  const [previews, setPreviews] = useState<ActiveListingPreview[]>([]);
  const [previewSelection, setPreviewSelection] = useState<Record<string, Set<string>>>({});
  const [busyPreviewId, setBusyPreviewId] = useState<string | null>(null);

  const loadPreviews = async () => {
    try {
      const res = await fetch(`/api/lots/${lotId}/listing-previews`, { cache: 'no-store' });
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        const list = json.data as ActiveListingPreview[];
        setPreviews(list);
        setPreviewSelection((prev) => {
          const next: Record<string, Set<string>> = { ...prev };
          for (const p of list) {
            if (!next[p.previewId]) {
              const readyIds = (p.items || []).filter((item) => item.ready).map((item) => item.cardId);
              next[p.previewId] = new Set(p.approvedIds.length ? p.approvedIds : readyIds);
            }
          }
          return next;
        });
      }
    } catch {
      // Non-fatal
    }
  };

  useEffect(() => {
    loadPreviews();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotId, highlightPreviewId]);

  const togglePreviewCard = (previewId: string, cardId: string) => {
    setPreviewSelection((prev) => {
      const next = new Set(prev[previewId] ?? []);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return { ...prev, [previewId]: next };
    });
  };

  const handlePreviewAction = async (previewId: string, action: 'approve' | 'dismiss') => {
    setBusyPreviewId(previewId);
    try {
      const cardIds = [...(previewSelection[previewId] ?? [])];
      const res = await fetch(`/api/lots/${lotId}/listing-previews/${previewId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'approve' ? { action, cardIds } : { action }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Action failed');
      notify(
        action === 'approve'
          ? `Recorded publish approval for ${json.data.approvedIds.length} ${json.data.approvedIds.length === 1 ? 'card' : 'cards'} on ${json.data.marketplace.toUpperCase()}`
          : 'Dismissed publish preview'
      );
      await loadPreviews();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update preview');
    } finally {
      setBusyPreviewId(null);
    }
  };

  if (previews.length === 0) return null;

  return (
    <div className="mb-3 space-y-3">
      {previews.map((preview) => {
        const isHighlighted = highlightPreviewId === preview.previewId;
        const selected = previewSelection[preview.previewId] ?? new Set<string>();
        const readyItems = (preview.items || []).filter((item) => item.ready);
        const marketplaceLabel = preview.marketplace === 'ebay' ? 'eBay' : 'Etsy';

        return (
          <div
            key={preview.previewId}
            className={`p-4 rounded-xl border text-sm ${
              isHighlighted
                ? 'bg-primary-500/15 border-primary-400/60 shadow-glow'
                : 'bg-surface-900/80 border-primary-500/30'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="font-semibold text-white">
                  ChatGPT {marketplaceLabel} Publish Preview ({preview.items.length}{' '}
                  {preview.items.length === 1 ? 'card' : 'cards'})
                </div>
                <div className="text-xs text-surface-300 mt-0.5">
                  {preview.status === 'approved' ? (
                    <span className="text-emerald-300">
                      Approved {preview.approvedIds.length} {preview.approvedIds.length === 1 ? 'card' : 'cards'} for{' '}
                      {marketplaceLabel} publish. Any card edit invalidates approval.
                    </span>
                  ) : (
                    <span>
                      Nothing has been published. Check the exact payload below and approve selected cards to allow ChatGPT to publish them.
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busyPreviewId === preview.previewId || selected.size === 0 || readyItems.length === 0}
                  onClick={() => handlePreviewAction(preview.previewId, 'approve')}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-medium text-xs transition-colors"
                >
                  Approve {selected.size} for {marketplaceLabel} publish
                </button>
                <button
                  type="button"
                  disabled={busyPreviewId === preview.previewId}
                  onClick={() => handlePreviewAction(preview.previewId, 'dismiss')}
                  className="px-3 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 text-surface-200 text-xs transition-colors"
                >
                  Dismiss
                </button>
              </div>
            </div>

            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-surface-700/70 text-surface-400">
                    <th className="py-1.5 pr-2 w-8">Pick</th>
                    <th className="py-1.5 pr-3">Row / Title</th>
                    <th className="py-1.5 pr-3">Price / Qty</th>
                    <th className="py-1.5 pr-3">Shipping / Returns</th>
                    <th className="py-1.5">Status / Blockers</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-800/70">
                  {preview.items.map((item) => {
                    const p = item.payload as Record<string, unknown> | null;
                    const shipping = p?.shipping as { service?: string; cost?: number; free?: boolean; handlingDays?: number } | undefined;
                    const returns = p?.returns as { accepted?: boolean; days?: number | null } | undefined;
                    const pkg = p?.package as { lengthIn?: number; widthIn?: number; heightIn?: number; weightOz?: number } | undefined;
                    const shipFrom = p?.shipFrom as { city?: string; state?: string; postalCode?: string } | undefined;
                    const isApproved = preview.approvedIds.includes(item.cardId);
                    return (
                      <tr key={item.cardId} className="align-top">
                        <td className="py-2 pr-2">
                          <input
                            type="checkbox"
                            disabled={!item.ready}
                            checked={selected.has(item.cardId)}
                            onChange={() => togglePreviewCard(preview.previewId, item.cardId)}
                            className="rounded border-surface-600"
                          />
                        </td>
                        <td className="py-2 pr-3">
                          <div className="font-medium text-white">
                            #{item.row} · {item.title || '(No title)'}
                          </div>
                          {p && (
                            <div className="text-surface-400 mt-0.5">
                              {preview.marketplace === 'ebay'
                                ? `Cat ${String(p.categoryId ?? '')} · ${String(p.format ?? '')} · ${(p.pictures as string[] | undefined)?.length ?? 0} photos`
                                : `Taxonomy ${String(p.taxonomyId ?? '')} · ${(p.photos as string[] | undefined)?.length ?? 0} photos`}
                            </div>
                          )}
                        </td>
                        <td className="py-2 pr-3 whitespace-nowrap text-surface-200">
                          {p?.price !== undefined ? `$${Number(p.price).toFixed(2)}` : '—'} · Qty {String(p?.quantity ?? 1)}
                        </td>
                        <td className="py-2 pr-3 text-surface-300">
                          {shipping ? (
                            <div>
                              <div>
                                {shipping.free ? 'Free shipping' : `$${Number(shipping.cost ?? 0).toFixed(2)}`} {shipping.service ?? ''}
                                {shipping.handlingDays !== undefined ? ` · ${shipping.handlingDays}d handling` : ''}
                                {returns ? ` · ${returns.accepted ? `${returns.days ?? 30}d returns` : 'No returns'}` : ''}
                              </div>
                              {pkg && (
                                <div>
                                  {pkg.lengthIn}×{pkg.widthIn}×{pkg.heightIn} in, {pkg.weightOz} oz
                                </div>
                              )}
                              {shipFrom && (
                                <div>
                                  Ships from {[shipFrom.city, shipFrom.state, shipFrom.postalCode].filter(Boolean).join(', ') || 'unknown'}
                                  {p?.bestOffer !== undefined ? ` · Best Offer ${p.bestOffer ? 'on' : 'off'}` : ''}
                                  {p?.bestOffer && p.bestOfferMinimumPrice != null ? ` · Min $${Number(p.bestOfferMinimumPrice).toFixed(2)}` : ''}
                                  {p?.bestOffer && p.bestOfferAutoAcceptPrice != null ? ` · Auto-accept $${Number(p.bestOfferAutoAcceptPrice).toFixed(2)}` : ''}
                                </div>
                              )}
                            </div>
                          ) : p?.shippingProfileId ? (
                            `Profile ${String(p.shippingProfileId)}`
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-2">
                          {item.blockers.length > 0 ? (
                            <ul className="text-red-300 space-y-0.5">
                              {item.blockers.map((b, idx) => (
                                <li key={idx}>• {b}</li>
                              ))}
                            </ul>
                          ) : isApproved ? (
                            <span className="text-emerald-300 font-medium">Approved for publish</span>
                          ) : (
                            <span className="text-primary-300">Ready for approval</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}

    </div>
  );
}
