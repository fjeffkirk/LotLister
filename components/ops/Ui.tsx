'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { channels, type Channel, type Demand } from '@/lib/operations';
import { Icon } from './Icon';
import { useStore } from './Workspace';

export const tints = { shopify: '#92ce70', ebay: '#85a9ff', etsy: '#fe9d66' };
export function StoreName({ id }: { id: Channel }) {
  return (
    <span className="chname">
      <i style={{ background: tints[id] }} />
      {channels[id]}
    </span>
  );
}
export function Status() {
  const { loading, warnings, available, storageError } = useStore();
  return (
    <div role="status">
      {loading.length > 0 && <div className="notice">Loading {loading.map((k) => channels[k]).join(', ')}…</div>}
      {warnings.length > 0 && (
        <div className="notice warn">
          {available.length > 0 && <b>Partial results. </b>}
          {warnings.join(' ')}{' '}
          <Link href="/settings" className="linker">
            Settings
          </Link>
        </div>
      )}
      {storageError && (
        <div className="notice warn">Browser storage unavailable. Progress may disappear on reload.</div>
      )}
    </div>
  );
}
export function Head({ title, desc, children }: { title: string; desc: ReactNode; children?: ReactNode }) {
  return (
    <section className="pagehead">
      <div>
        <h1>{title}</h1>
        <p>{desc}</p>
      </div>
      <div className="pageacts">{children}</div>
    </section>
  );
}
export function Photo({ src }: { src?: string | null }) {
  return src && /^https:\/\//.test(src) ? (
    <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" />
  ) : (
    <span className="noimg">
      <Icon name="box" size={21} />
    </span>
  );
}
export function Search({ q, set, hint }: { q: string; set: (s: string) => void; hint: string }) {
  return (
    <label className="search">
      <Icon name="search" />
      <input type="search" aria-label={hint} placeholder={hint} value={q} onChange={(e) => set(e.target.value)} />
    </label>
  );
}
export function Seg({ options, value, set }: { options: string[]; value: string; set: (s: string) => void }) {
  return (
    <div className="seg">
      {options.map((k) => (
        <button key={k} aria-pressed={value === k} onClick={() => set(k)}>
          {k}
        </button>
      ))}
    </div>
  );
}
export function Drawer({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      id="detail"
      ref={ref}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current && e.clientX < ref.current.getBoundingClientRect().left) close();
      }}
    >
      <div className="detailhead">
        {title}
        <button aria-label="Close" className="close" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function Variant({ item }: { item: Demand }) {
  const colors: Record<string, string> = {
    black: '#090a0d',
    white: '#f7f8ff',
    blue: '#3974d7',
    red: '#e9565d',
    'light purple': '#caabff',
    orange: '#ffad64',
    green: '#57bd8e',
    pink: '#f89dc6',
    'light pink': '#f5c0dd',
    yellow: '#ffd968',
  };
  return (
    <>
      {item.variant
        .split(' / ')
        .map((name, i) =>
          colors[name.toLowerCase()] ? (
            <i key={i} className="swatch" style={{ background: colors[name.toLowerCase()] }} />
          ) : null,
        )}
      {item.variant}
    </>
  );
}
// Next may render a destination before the address bar updates. Use the router's
// destination parameters for first render as well as history navigation.
export function useParamState(key: string, fallback: string) {
  const initial = useSearchParams().get(key) || fallback;
  const [value, change] = useState(initial);
  useEffect(() => change(initial), [initial]);
  return [value, change] as const;
}
