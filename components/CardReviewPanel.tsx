'use client';

import { useEffect, useMemo, useState } from 'react';
import { CardItemWithImages } from '../lib/types';
import { readPriceComps, readReviewNotes, reviewFlags } from '../lib/card-drafts';
import { conditionShortLabel, graderShortLabel, GRADED_CONDITION_TYPE } from '../lib/card-fields';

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
  cards: CardItemWithImages[];
  lotListingType?: string | null;
  highlightPreviewId?: string | null;
  onCardsUpdated: () => Promise<void> | void;
  onCellChange: (cardId: string, field: string, value: unknown) => Promise<void> | void;
  notify: (message: string) => void;
}

export default function CardReviewPanel({
  lotId,
  cards,
  lotListingType,
  highlightPreviewId,
  onCardsUpdated,
  onCellChange,
  notify,
}: CardReviewPanelProps) {
  const reviewCards = useMemo(
    () =>
      cards
        .map((card, index) => ({ card, row: index + 1 }))
        .filter(({ card }) => card.needsReview && !card.ebayItemId && !card.etsyListingId),
    [cards]
  );

  const [expanded, setExpanded] = useState(true);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [approving, setApproving] = useState(false);
  const [previews, setPreviews] = useState<ActiveListingPreview[]>([]);
  const [previewSelection, setPreviewSelection] = useState<Record<string, Set<string>>>({});
  const [busyPreviewId, setBusyPreviewId] = useState<string | null>(null);

  // Sync selectedIds when reviewCards change (keep valid selections, default-select cards with no blockers)
  useEffect(() => {
    setSelectedIds((prev) => {
      const valid = new Set(reviewCards.map(({ card }) => card.id));
      const next = new Set([...prev].filter((id) => valid.has(id)));
      if (next.size === 0 && reviewCards.length > 0) {
        for (const { card } of reviewCards) {
          const flags = reviewFlags(card, lotListingType);
          if (!flags.some((f) => f.level === 'blocker')) next.add(card.id);
        }
      }
      return next;
    });
  }, [reviewCards, lotListingType]);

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

  const toggleRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const approveSelectedDrafts = async (applySuggestedPrices = false) => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setApproving(true);
    try {
      const res = await fetch(`/api/lots/${lotId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardIds: ids, applySuggestedPrices }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Approval failed');
      notify(`Approved ${json.data.approvedCount} selected ${json.data.approvedCount === 1 ? 'card' : 'cards'}`);
      setSelectedIds(new Set());
      await onCardsUpdated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to approve selected cards');
    } finally {
      setApproving(false);
    }
  };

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

  if (reviewCards.length === 0 && previews.length === 0) return null;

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
                                  {p?.bestOffer && !p.bestOfferAutoAcceptPrice && !p.bestOfferMinimumPrice ? ', no automatic thresholds' : ''}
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

      {reviewCards.length > 0 && (
        <div className="p-3.5 bg-amber-500/10 border border-amber-400/30 rounded-xl text-amber-50 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="font-semibold">
                {reviewCards.length} {reviewCards.length === 1 ? 'card awaits' : 'cards await'} your draft review
              </span>
              <span className="text-amber-200/80 text-xs ml-2">
                Check uncertain fields, condition, and sold-comp prices, then approve selected rows in one pass.
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedIds(new Set(reviewCards.map(({ card }) => card.id)))}
                className="px-2.5 py-1 rounded-lg bg-surface-800/80 hover:bg-surface-700 text-xs text-surface-200"
              >
                Select all
              </button>
              <button
                type="button"
                disabled={approving || selectedIds.size === 0}
                onClick={() => approveSelectedDrafts(false)}
                className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-surface-950 font-semibold text-xs transition-colors"
              >
                {approving ? 'Approving…' : `Approve selected (${selectedIds.size})`}
              </button>
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="px-2 py-1 text-xs text-amber-200 hover:text-white"
              >
                {expanded ? 'Hide grid' : 'Show grid'}
              </button>
            </div>
          </div>

          {expanded && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-amber-400/20 text-amber-200/80">
                    <th className="py-1.5 pr-2 w-8">Pick</th>
                    <th className="py-1.5 pr-3">Card</th>
                    <th className="py-1.5 pr-3">Condition</th>
                    <th className="py-1.5 pr-3">Suggested &amp; Sold Comps</th>
                    <th className="py-1.5 pr-3">Listing Price</th>
                    <th className="py-1.5">Flags &amp; Uncertain Fields</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-amber-400/15">
                  {reviewCards.map(({ card, row }) => {
                    const flags = reviewFlags(card, lotListingType);
                    const notes = readReviewNotes(card);
                    const comps = readPriceComps(card);
                    const isGraded = card.conditionType === GRADED_CONDITION_TYPE;
                    return (
                      <tr key={card.id} className="align-top">
                        <td className="py-2 pr-2">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(card.id)}
                            onChange={() => toggleRow(card.id)}
                            className="rounded border-amber-400/40"
                          />
                        </td>
                        <td className="py-2 pr-3 max-w-xs">
                          <div className="font-medium text-white">
                            #{row} · {card.title || '(Untitled)'}
                          </div>
                          <div className="text-amber-200/75 mt-0.5">
                            {card.category || <span className="text-red-300">Sport missing</span>}
                            {card.ebayCategoryId ? ` · eBay #${card.ebayCategoryId}` : ''}
                            {card.quantity > 1 ? ` · Qty ${card.quantity}` : ''}
                          </div>
                        </td>
                        <td className="py-2 pr-3">
                          {isGraded ? (
                            <span>
                              {card.grader ? graderShortLabel(card.grader) : 'Graded'} {card.grade || '?'}
                            </span>
                          ) : card.condition ? (
                            <span>{conditionShortLabel(card.condition)}</span>
                          ) : (
                            <span className="text-red-300">Unjudged</span>
                          )}
                          {card.conditionNotes && (
                            <div className="text-amber-200/75 mt-0.5 max-w-[180px] truncate" title={card.conditionNotes}>
                              {card.conditionNotes}
                            </div>
                          )}
                        </td>
                        <td className="py-2 pr-3 max-w-xs">
                          {card.suggestedPrice !== null && card.suggestedPrice !== undefined ? (
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-emerald-300">${card.suggestedPrice.toFixed(2)}</span>
                              {card.salePrice !== card.suggestedPrice && (
                                <button
                                  type="button"
                                  onClick={() => onCellChange(card.id, 'salePrice', card.suggestedPrice)}
                                  className="px-1.5 py-0.5 rounded bg-emerald-600/30 hover:bg-emerald-600/50 text-emerald-200 text-[11px]"
                                >
                                  Use
                                </button>
                              )}
                            </div>
                          ) : (
                            <span className="text-amber-200/70">Blank (no reliable comps)</span>
                          )}
                          {comps.length > 0 && (
                            <ul className="mt-1 space-y-0.5">
                              {comps.slice(0, 3).map((comp, idx) => (
                                <li key={idx} className="text-[11px] text-amber-100/80">
                                  <a
                                    href={comp.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="underline hover:text-white"
                                  >
                                    ${comp.price.toFixed(2)} ({comp.soldDate}, {comp.matchQuality})
                                  </a>
                                  {comp.notes ? ` — ${comp.notes}` : ''}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                        <td className="py-2 pr-3 whitespace-nowrap">
                          {card.salePrice !== null && card.salePrice !== undefined ? (
                            <span className="font-medium text-white">${card.salePrice.toFixed(2)}</span>
                          ) : (
                            <span className="text-red-300">Blank</span>
                          )}
                        </td>
                        <td className="py-2 space-y-0.5">
                          {flags.length === 0 && notes.uncertain.length === 0 ? (
                            <span className="text-emerald-300">No flags</span>
                          ) : (
                            flags.map((flag, idx) => (
                              <div
                                key={idx}
                                className={flag.level === 'blocker' ? 'text-red-300' : 'text-amber-200'}
                              >
                                {flag.level === 'blocker' ? 'Blocker: ' : 'Check: '}
                                {flag.message}
                              </div>
                            ))
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
