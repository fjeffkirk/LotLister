'use client';

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { cardBestOffer, type CardOfferProfile } from '../lib/card-best-offer';
import { isCardGraded, missingFieldLabels } from '../lib/card-completeness';
import { readPriceComps, type ReviewFlag } from '../lib/card-drafts';
import {
  cardListingType, CONDITION_FIELD_OPTIONS, graderShortLabel, parseFieldValue, parsePrice, SELECT_FIELD_OPTIONS,
} from '../lib/card-fields';
import {
  approvalIds, matchesFilter, reviewRows, searchRows, type ReviewFilter, type ReviewRow,
} from '../lib/draft-review';
import { imagePathToBrowserSrc } from '../lib/imageUrls';
import type { CardItemWithImages } from '../lib/types';
import { sortCardImages } from './grid/PhotoPanel';
import ZoomPhoto from './grid/ZoomPhoto';
import { AlertIcon, CheckIcon, ChevronDownIcon, CloseIcon, ImageIcon, TableIcon } from './ui/icons';
import './draft-review.css';

interface Props {
  cards: CardItemWithImages[];
  listingType: string;
  offerProfile?: CardOfferProfile | null;
  search: string;
  target: string | null;
  approving: string[];
  onApprove: (ids: string[]) => void;
  onEdit: (id: string, field: string, value: unknown) => void;
  onSwitch: () => void;
  onPhotos?: (focusCard: string) => void;
  onResetSearch: () => void;
  notify: (message: string) => void;
}

const filters: [ReviewFilter, string][] = [
  ['all', 'All cards'], ['pending', 'Pending'], ['clear', 'Clear'], ['flagged', 'Flagged'], ['blocked', 'Blocked'],
];

const money = (n: number) => '$' + n.toFixed(2);

export default function DraftReview({
  cards, listingType, offerProfile, search, target, approving, onApprove, onEdit, onSwitch, onPhotos, onResetSearch, notify,
}: Props) {
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [photo, setPhoto] = useState<{ card: CardItemWithImages; index: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const rejectedEdit = useRef(false);
  const rows = useMemo(() => reviewRows(cards, listingType), [cards, listingType]);
  const found = useMemo(() => searchRows(rows, search), [rows, search]);
  // Keep the corrected row in reach until approval, even when its last flag just cleared.
  const visible = useMemo(() => found.filter((row) =>
    matchesFilter(row, filter) || (row.pending && row.card.id === editing)
  ), [found, filter, editing]);
  const eligible = useMemo(() => visible.filter((row) => row.pending && !row.blocked), [visible]);
  const selected = useMemo(() => approvalIds(visible, selection), [visible, selection]);
  const clear = eligible.filter((row) => !row.issues.length);
  const busy = approving.length > 0;
  const selectAll = useRef<HTMLInputElement>(null);
  const top = useRef<HTMLElement>(null);

  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selected.length > 0 && selected.length < eligible.length;
    // Discard hidden selections permanently so clearing a search can't silently restore them.
    if (selection.size !== selected.length) setSelection(new Set(selected));
  }, [eligible, selection, selected]);

  useEffect(() => {
    setEditing(null);
    if (top.current && top.current.getBoundingClientRect().top < 0) top.current.scrollIntoView();
  }, [search, filter]);

  useEffect(() => {
    if (target) {
      const item = document.getElementById('draft-' + target);
      item?.focus({ preventScroll: true });
      item?.scrollIntoView({ block: 'center' });
    }
  }, [target]);

  function toggle(id: string) {
    setSelection((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function edit(id: string, field: string, value: unknown) {
    setEditing(id);
    onEdit(id, field, value);
  }

  // A click on Approve can itself blur an invalid input. Never approve the reverted value in that gesture.
  function approve(ids: string[]) {
    if (!rejectedEdit.current) onApprove(ids);
  }

  return (
    <section ref={top} aria-label="Draft review" className="draft-review panel"
      onPointerDownCapture={() => { rejectedEdit.current = false; }}
      onKeyDownCapture={() => { rejectedEdit.current = false; }}>
      <div className="dr-sticky">
        <div className="dr-toolbar">
          <div className="dr-filters" role="group" aria-label="Filter cards">
            {filters.map(([key, label]) => {
              const count = found.filter((row) => matchesFilter(row, key)).length;
              return (
                <button key={key} aria-pressed={key === filter} onClick={() => setFilter(key)} data-filter={key}>
                  {label} <span>{count}</span>
                </button>
              );
            })}
          </div>
          <div className="dr-actions">
            {selected.length > 0 ? (
              <>
                <button disabled={busy} onClick={() => setSelection(new Set())}>Deselect</button>
                <button className="btn btn-primary" disabled={busy} onClick={() => approve(selected)}
                  title="Approve selected drafts without publishing">
                  {busy && approving.length > 1 ? 'Approving…' : `Approve selected (${selected.length})`}
                </button>
              </>
            ) : (
              <button className="dr-select-clear" disabled={busy || !clear.length}
                title="Select visible drafts with no flags"
                onClick={() => setSelection(new Set(clear.map((row) => row.card.id)))}>
                Select unflagged ({clear.length})
              </button>
            )}
            {onPhotos && <button className="flex min-w-8 items-center justify-center gap-1.5 border border-white/15" title="Review and rotate photos" aria-label="Review and rotate photos"
              onClick={() => onPhotos('')} disabled={busy}>
              <ImageIcon size={15} /><span className="hidden md:inline">Photos</span>
            </button>}
            <button className="dr-switch" onClick={onSwitch} disabled={busy}>
              <TableIcon size={15} /><span className="hidden md:inline">Spreadsheet</span><span className="md:hidden">Editor</span>
            </button>
          </div>
        </div>
        <div className="dr-grid dr-columns">
          <input type="checkbox" ref={selectAll} aria-label="Select all eligible visible drafts"
            checked={!!eligible.length && selected.length === eligible.length} disabled={busy || !eligible.length}
            onChange={(e) => setSelection(new Set(e.target.checked ? eligible.map((row) => row.card.id) : []))} />
          <span>Card</span><span>Condition</span><span>Sold comps</span><span>List price</span><span>Review</span><span>Draft</span>
        </div>
      </div>
      <ul aria-label="Cards">
        {visible.map((row) => (
          <CardRow key={row.card.id} row={row} listingType={listingType} offerProfile={offerProfile} selected={selection.has(row.card.id)}
            busy={busy} saving={approving.includes(row.card.id)} onSelect={toggle} onEdit={edit}
            onApprove={approve} onPhoto={setPhoto}
            onInvalidEdit={(message) => { rejectedEdit.current = true; notify(message); }} />
        ))}
      </ul>
      {!visible.length && (
        <div className="p-8 text-center text-sm text-surface-300">
          {search ? 'No matches in this view.' : 'No cards left in this view.'}
          <button className="ml-2 text-primary-300" onClick={() => { setFilter('all'); onResetSearch(); }}>Show all cards</button>
        </div>
      )}
      {photo && <PhotoViewer {...photo} onClose={() => setPhoto(null)}
        onAdjust={onPhotos && !busy && !photo.card.ebayItemId && !photo.card.etsyListingId && photo.card.status !== 'Exported'
          ? () => { setPhoto(null); onPhotos(photo.card.id); } : undefined} />}
    </section>
  );
}

function issueText(issue: ReviewFlag) {
  const { field, message } = issue;
  if (message.startsWith('ChatGPT is unsure: ')) {
    const label = field.replace(/([A-Z])/g, ' $1').toLowerCase();
    return <><strong className="capitalize">{label}</strong> · {message.slice('ChatGPT is unsure: '.length)}</>;
  }
  if (field === 'suggestedPrice') return message.startsWith('No sold') ? 'No sold comps found' : 'No close price match';
  if (field === 'listPrice' && issue.level === 'check') return 'Price differs from suggestion';
  if (field === 'condition') return 'Choose a condition';
  if (field === 'listPrice') return 'Enter a listing price';
  return message[0].toUpperCase() + message.slice(1);
}

interface RowProps extends Pick<Props, 'onEdit' | 'onApprove' | 'listingType' | 'offerProfile'> {
  row: ReviewRow;
  busy: boolean;
  saving: boolean;
  selected: boolean;
  onSelect: (id: string) => void;
  onInvalidEdit: (message: string) => void;
  onPhoto: (photo: { card: CardItemWithImages; index: number }) => void;
}

function CardRow({ row, listingType, offerProfile, busy, saving, selected, onSelect, onEdit, onApprove, onPhoto, onInvalidEdit }: RowProps) {
  const { card, number, issues, pending, blocked } = row;
  const [expanded, setExpanded] = useState(false);
  const images = useMemo(() => sortCardImages(card.images), [card.images]);
  const listed = !!(card.ebayItemId || card.etsyListingId);
  const graded = isCardGraded(card);
  const label = 'card ' + number;
  const price = card.salePrice?.toFixed(2) ?? '';
  const priceInput = useRef<HTMLInputElement>(null);
  const conditionInput = useRef<HTMLSelectElement>(null);
  const suggested = card.suggestedPrice;
  const listing = cardListingType(card, { listingType });
  const { bestOfferMinimumPrice } = cardBestOffer(card, { ...offerProfile, listingType });
  const disabled = busy || listed;
  const status = listed ? (card.ebayItemId ? 'On eBay' : 'On Etsy') : missingFieldLabels(card).length ? 'Incomplete' : 'Ready';

  function fixFields() {
    const issue = issues.find((item) => item.level === 'blocker');
    if (issue?.field === 'listPrice') return priceInput.current?.focus();
    if (issue?.field === 'condition') return conditionInput.current?.focus();
    setExpanded(!expanded);
  }

  function commit(field: string, input: string, name: string) {
    const value = parseFieldValue(field, input);
    if (value === undefined || (field === 'salePrice' && value !== null && (!Number.isFinite(value) || value === 0))) {
      onInvalidEdit('Enter a valid ' + name.toLowerCase() + '. The previous value was kept.');
      return false;
    }
    if (value !== card[field as keyof CardItemWithImages]) onEdit(card.id, field, value);
    return true;
  }

  return (
    <li id={'draft-' + card.id} tabIndex={-1} className="dr-row" aria-label={'Card ' + number}
      data-selected={selected} data-status={blocked ? 'blocked' : issues.length ? 'check' : 'normal'}>
      <div className="dr-grid dr-main">
        <div className="dr-id">
          {pending && <input type="checkbox" aria-label={'Select ' + label} disabled={blocked || busy}
            checked={selected && !blocked} onChange={() => onSelect(card.id)} />}
          <span>#{number}</span>
        </div>
        <div className="dr-identity">
          <div className="dr-photos">
            {images.slice(0, 2).map((img, index) => (
              <button key={img.id} onClick={() => onPhoto({ card, index })} aria-label={`View ${index ? 'back' : 'front'} of ${label}`}>
                <img loading="lazy" alt="" src={imagePathToBrowserSrc(img.thumbPath || img.originalPath)} />
                {index === 1 && images.length > 2 && <span>+{images.length - 2}</span>}
              </button>
            ))}
            {!images.length && <ImageIcon className="text-surface-400" />}
          </div>
          <div className="min-w-0">
            <button className="dr-title" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
              {card.title || card.name || 'Untitled card'}
            </button>
            <div className="dr-meta">
              {card.category && <span>{card.category}</span>}
              {listing === 'Auction' && <span>Auction</span>}
              {card.quantity > 1 && <span>Qty {card.quantity}</span>}
              <button className="dr-detail" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
                aria-label={`${expanded ? 'Close' : 'Open'} details for ${label}`}>
                {expanded ? 'Close' : listed ? 'Details' : 'Edit'} <ChevronDownIcon size={13} />
              </button>
            </div>
          </div>
        </div>
        <div className="dr-condition">
          {graded ? (
            <button disabled={disabled} onClick={() => setExpanded(!expanded)} className="text-primary-200">
              {card.grader ? graderShortLabel(card.grader) : 'Graded'} {card.grade || '?'}
            </button>
          ) : (
            <select ref={conditionInput} aria-label={'Condition for ' + label} value={card.condition || ''} disabled={disabled}
              onChange={(e) => onEdit(card.id, 'condition', e.target.value)}>
              <option value="" disabled>Set condition</option>
              {CONDITION_FIELD_OPTIONS.map(({ label: text, value }) => <option value={value} key={value}>{text}</option>)}
            </select>
          )}
          {card.conditionNotes && <p>{card.conditionNotes}</p>}
        </div>
        <Comps card={card} />
        <div className="dr-price">
          <label>
            <span>$</span>
            <input ref={priceInput} key={price} type="text" inputMode="decimal" defaultValue={price} placeholder="Price"
              aria-label={'List price for ' + label} disabled={disabled}
              onFocus={(e) => e.target.select()}
              onBlur={(e) => {
                if (commit('salePrice', e.target.value, 'price')) e.target.value = parsePrice(e.target.value)?.toFixed(2) ?? '';
                else e.target.value = price;
              }}
              onKeyDown={blurOnEnter} />
          </label>
          {!listed && bestOfferMinimumPrice != null && <small>Min offer {money(bestOfferMinimumPrice)}</small>}
          {suggested != null && (suggested !== card.salePrice && !listed ? (
            <button className="dr-use" disabled={busy} onClick={() => onEdit(card.id, 'salePrice', suggested)}
              aria-label={`Use suggested ${money(suggested)} for ${label}`}>Use {money(suggested)}</button>
          ) : <small>Suggested {money(suggested)}</small>)}
        </div>
        <div className="dr-issues">
          {issues.length ? issues.map((issue, index) => (
            <div key={index} data-level={issue.level}>
              <AlertIcon size={15} /><span><span className="sr-only">{issue.level === 'blocker' ? 'Blocked. ' : 'Check. '}</span>{issueText(issue)}</span>
            </div>
          )) : pending ? <span className="dr-check" title="No flags" role="img" aria-label="No flags"><CheckIcon size={18} strokeWidth={2.5} /></span> : null}
        </div>
        <div className="dr-decision">
          {pending ? (
            blocked ? <button className="dr-fix" disabled={busy} onClick={fixFields}>
              {expanded && !issues.some((i) => i.level === 'blocker' && ['listPrice', 'condition'].includes(i.field)) ? 'Close' : 'Fix fields'}
            </button> :
            <button className="dr-approve" disabled={busy} aria-label={'Approve draft for ' + label}
              onClick={() => onApprove([card.id])}>{saving ? 'Saving…' : 'Approve'}</button>
          ) : <span className="text-surface-300">{status}</span>}
        </div>
      </div>
      {expanded && <Fields card={card} row={number} disabled={disabled} commit={commit} />}
    </li>
  );
}

// Use the normal editor's parser and autosave queue. Escape restores the prior value.
function blurOnEnter(e: React.KeyboardEvent<HTMLInputElement>) {
  if (e.key === 'Escape') e.currentTarget.value = e.currentTarget.defaultValue;
  if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
}

function Fields({ card, row, disabled, commit }: {
  card: CardItemWithImages; row: number; disabled: boolean;
  commit: (field: string, value: string, name: string) => boolean;
}) {
  const field = (name: keyof CardItemWithImages, label: string, wide = false) => {
    const value = String(card[name] ?? '');
    const options = SELECT_FIELD_OPTIONS[name];
    const id = label + ' for card ' + row;
    const props = {
      defaultValue: value, 'aria-label': id,
      onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (!commit(name, e.target.value, label)) e.target.value = value;
      },
    };
    return (
      <label className={wide ? 'dr-wide' : ''}>
        {label}
        {options ? (
          <select aria-label={id} value={value} onChange={(e) => commit(name, e.target.value, label)}>
            <option value="" disabled={name !== 'listingType'}>{name === 'listingType' ? 'Lot default' : 'Choose…'}</option>
            {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        ) : name === 'description' || name === 'conditionNotes' ? (
          <textarea key={value} {...props} rows={2} maxLength={name === 'conditionNotes' ? 1000 : undefined} />
        ) : <input key={value} {...props} onKeyDown={blurOnEnter} />}
      </label>
    );
  };
  return (
    <fieldset className="dr-fields" disabled={disabled}>
      {field('title', 'Listing title', true)}
      {field('name', 'Player')}{field('year', 'Year')}{field('brand', 'Brand')}{field('setName', 'Set')}
      {field('cardNumber', 'Card number')}{field('subsetParallel', 'Parallel')}{field('variation', 'Variation')}
      {field('team', 'Team')}{field('attributes', 'Attributes')}{field('category', 'Sport')}
      {field('ebayCategoryId', 'eBay category')}{field('quantity', 'Quantity')}{field('listingType', 'Format')}
      {field('conditionType', 'Graded or raw')}
      {isCardGraded(card) && <>{field('grader', 'Grader')}{field('grade', 'Grade')}{field('certNo', 'Cert number')}</>}
      {field('conditionNotes', 'Condition notes', true)}{field('description', 'Description', true)}
    </fieldset>
  );
}

const Comps = memo(function Comps({ card }: { card: CardItemWithImages }) {
  const comps = readPriceComps(card);
  const [more, setMore] = useState(false);
  if (!comps.length) return <div className="dr-comps dr-empty" aria-label="No sold comps">–</div>;
  return (
    <div className="dr-comps">
      <span className="dr-mobile-label">Sold comps</span>
      {comps.slice(0, more ? undefined : 3).map((comp, index) => (
        <div key={index}>
          <a href={comp.url} target="_blank" rel="noopener noreferrer" title={comp.title}>
            <strong>{money(comp.price)}</strong> <time dateTime={comp.soldDate}>{comp.soldDate}</time>
            <span>{comp.matchQuality}</span>
          </a>
          {comp.notes && <p>{comp.notes}</p>}
        </div>
      ))}
      {comps.length > 3 && <button className="text-primary-300" onClick={() => setMore(!more)} aria-expanded={more}>
        {more ? 'Show less' : '+' + (comps.length - 3) + ' more'}
      </button>}
    </div>
  );
});

function PhotoViewer({ card, index, onClose, onAdjust }: { card: CardItemWithImages; index: number; onClose: () => void; onAdjust?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const images = sortCardImages(card.images);
  const [current, setCurrent] = useState(index);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} className="dr-viewer" aria-label="Card photos" onCancel={onClose}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          setCurrent((current + (e.key === 'ArrowLeft' ? -1 : 1) + images.length) % images.length);
        }
      }}>
      <header><span>{card.title}</span><button onClick={onClose} aria-label="Close photos"><CloseIcon /></button></header>
      <div className="min-h-0 flex-1">
        <ZoomPhoto key={current} src={imagePathToBrowserSrc(images[current].originalPath)} alt={card.title || 'Card scan'} />
      </div>
      <footer>
        {images.map((image, i) => <button key={image.id} aria-pressed={i === current} onClick={() => setCurrent(i)}>
          {i === 0 ? 'Front' : i === 1 ? 'Back' : 'Photo ' + (i + 1)}
        </button>)}
        {onAdjust && <button onClick={onAdjust}>Rotate</button>}
      </footer>
    </dialog>
  );
}
