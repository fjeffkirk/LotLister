'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { readReviewNotes } from '../lib/card-drafts';
import { imagePathToBrowserSrc } from '../lib/imageUrls';
import { suggestedTurns, type PhotoTurn, type Turn } from '../lib/photo-suggestions';
import type { LotWithCards } from '../lib/types';
import { CloseIcon } from './ui/icons';
import './lot-photos.css';

type Props = {
  lotId: string;
  focusCard: string;
  beforeOpen: () => Promise<void>;
  onClose: (count: number) => void;
};
type Angles = Record<string, Turn>;
type Saved = { cardId: string; status: 'saved' | 'error'; error?: string };

function TurnIcon({ left = false }: { left?: boolean }) {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    style={{ transform: left ? 'scaleX(-1)' : undefined }}>
    <path d="M21 10a9 9 0 1 0-2 8M21 4v6h-6" /></svg>;
}

export default function LotPhotos({ lotId, focusCard, beforeOpen, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [lot, setLot] = useState<LotWithCards | null>(null);
  const [angles, setAngles] = useState<Angles>({});
  const [changedOnly, setChangedOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedCount, setSavedCount] = useState(0);
  const [done, setDone] = useState(false);
  const loading = useRef(false);
  const grid = useRef<HTMLDivElement>(null);
  const [discard, setDiscard] = useState(false);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const controller = new AbortController();
    // Inline edits can change the version. Take a fresh snapshot after they finish.
    (async () => {
      await beforeOpen();
      const res = await fetch('/api/lots/' + lotId, { cache: 'no-store', signal: controller.signal });
      const body = await res.json();
      if (!res.ok || !body.success || body.data?.id !== lotId) throw new Error('Unable to open the lot. Reload and try again.');
      setLot(body.data);
    })().catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => { controller.abort(); el.close(); };
  }, [lotId, beforeOpen]);

  const rows = useMemo(() => (lot?.cardItems ?? []).map((card, i) => {
    const images = [...card.images].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    const suggestions = readReviewNotes(card).uncertain.flatMap(n => suggestedTurns(n, images));
    return { card, number: i + 1, images, suggestions };
  }).filter(({card, images}) => images.length && !card.ebayItemId && !card.etsyListingId && card.status !== 'Exported'), [lot]);

  useEffect(() => {
    if (focusCard && lot) document.getElementById('orientation-' + focusCard)?.scrollIntoView({block: 'center'});
  }, [focusCard, lot]);

  const suggestions = rows.flatMap(r => r.suggestions);
  const count = Object.keys(angles).length;
  const visible = changedOnly && count ? rows.filter(r => r.images.some(img => angles[img.id])) : rows;
  const working = saving || done;

  function change(photoId: string, delta: number) {
    if (working) return;
    setDiscard(false);
    setAngles(prev => {
      const next = { ...prev };
      const value = ((prev[photoId] || 0) + delta + 360) % 360;
      if (!value) delete next[photoId];
      else next[photoId] = value as Turn;
      return next;
    });
  }

  function close() {
    if (loading.current) return;
    if (count && !done && !discard) { setDiscard(true); return; }
    onClose(savedCount);
  }

  async function save() {
    if (!count || working || loading.current) return;
    loading.current = true;
    setSaving(true);
    setDiscard(false);
    setError('');
    const edits = rows.map(({card, images}) => ({
      cardId: card.id, expectedVersion: new Date(card.updatedAt).toISOString(),
      photos: images.flatMap<PhotoTurn>(image => angles[image.id] ? [{ photoId: image.id, degrees: angles[image.id] }] : []),
    })).filter(row => row.photos.length);
    let success = 0;
    const failures: string[] = [];
    try {
      for (let i = 0; i < edits.length; i += 6) {
        const group = edits.slice(i, i + 6);
        const res = await fetch('/api/lots/' + lotId + '/photos/rotate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ edits: group }),
        });
        const body = await res.json();
        if (!res.ok || !Array.isArray(body.results)) throw new Error(body.error || 'Unable to verify the changes.');
        for (const edit of group) {
          const result: Saved | undefined = body.results.find((r: Saved) => r.cardId === edit.cardId);
          if (result?.status === 'saved') success += edit.photos.length;
          else failures.push('#' + rows.find(r => r.card.id === edit.cardId)?.number + ' ' + (result?.error || 'Save could not be verified.'));
        }
        setSavedCount(success);
      }
    } catch {
      failures.push('Connection interrupted. Close and reopen Photos to check what saved before retrying.');
    } finally {
      loading.current = false;
      setSaving(false);
    }
    if (failures.length) {
      setDone(true);
      setError(success + ' of ' + count + ' photos saved. ' + failures.join(' '));
    } else onClose(success);
  }

  return <dialog ref={dialog} className="lot-photos" aria-labelledby="orientation-heading"
    onCancel={e => { e.preventDefault(); close(); }}>
    <header>
      <div>
        <h2 id="orientation-heading">Photo orientation</h2>
        <p>Turn each side so its text reads upright. Originals are kept.</p>
      </div>
      <button aria-label="Close photo editor" onClick={close} disabled={saving}><CloseIcon /></button>
    </header>
    <nav aria-label="Photo filters">
      <button aria-pressed={!changedOnly || !count} disabled={working} onClick={() => setChangedOnly(false)}>All cards ({rows.length})</button>
      <button aria-pressed={changedOnly && !!count} disabled={working || !count} onClick={() => setChangedOnly(true)}>Changed ({count})</button>
      {!!suggestions.length && <button disabled={working || !!count} className="lp-link" onClick={() => {
        setAngles(Object.fromEntries(suggestions.map(p => [p.photoId, p.degrees])));
        setChangedOnly(true);
        grid.current?.scrollTo(0, 0);
      }}>Preview suggested turns ({suggestions.length})</button>}
    </nav>
    {error && <div className="lp-error" role="alert">{error}</div>}
    <div ref={grid} className="lp-grid">
      {!error && !lot && <p role="status">Loading photos…</p>}
      {lot && !rows.length && <p>No editable photos in this lot.</p>}
      {visible.map(({card, number, images}) => <section key={card.id} id={'orientation-' + card.id}>
        <h3><span>#{number}</span> {card.title || card.name || 'Untitled card'}</h3>
        <div className="lp-pair">
          {images.map((img, i) => {
            const side = i === 0 ? 'Front' : i === 1 ? 'Back' : 'Photo ' + (i + 1);
            const label = side.toLowerCase() + ' of card ' + number;
            const angle = angles[img.id] || 0;
            return <div className="lp-side" key={img.id} data-turned={!!angle}>
              <div className="lp-frame">
                <img alt={label} src={imagePathToBrowserSrc(img.thumbPath || img.originalPath)}
                  loading="lazy" style={{ transform: 'rotate(' + angle + 'deg)' }} />
              </div>
              <div className="lp-controls">
                <button aria-label={'Rotate ' + label + ' left'} disabled={working} onClick={() => change(img.id, -90)}><TurnIcon left /></button>
                <span>{side}</span>
                <button aria-label={'Rotate ' + label + ' right'} disabled={working} onClick={() => change(img.id, 90)}><TurnIcon /></button>
              </div>
            </div>;
          })}
        </div>
      </section>)}
    </div>
    <footer>
      {discard ? <>
        <span>Discard unsaved turns?</span>
        <button disabled={saving} onClick={() => setDiscard(false)}>Keep editing</button>
        <button className="btn btn-secondary" onClick={close}>Discard</button>
      </> : <>
        <span role="status">{saving ? 'Saving ' + savedCount + ' of ' + count + '…' : done ? 'Check the results above.' : count ? 'Changed cards return to review.' : 'No changes'}</span>
        <button disabled={saving || !count || done} onClick={() => { setAngles({}); setChangedOnly(false); }}>Reset</button>
        {done ? <button className="btn btn-primary" onClick={close}>Close</button> :
          <button className="btn btn-primary" disabled={saving || !count} onClick={save}>Save {count || ''} {count === 1 ? 'photo' : 'photos'}</button>}
      </>}
    </footer>
  </dialog>;
}
