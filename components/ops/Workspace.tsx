'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useCommandPalette } from '../CommandPalette';
import { useUser } from '../UserProvider';
import { Logo } from '../ui/Logo';
import { AccountMenu } from '../ui/AccountMenu';
import { Icon } from './Icon';
import {
  channels,
  stores,
  demands,
  compareListings,
  dateKey,
  type Channel,
  type Queue,
  type Catalog,
  type Progress,
} from '@/lib/operations';

const groups = [
  [
    'Store',
    [
      ['/', 'Overview', 'home'],
      ['/ops/orders', 'Orders', 'orders'],
      ['/ops/production', 'Production', 'production'],
      ['/ops/products', 'Products', 'box'],
      ['/ops/inventory', 'Inventory', 'inventory'],
    ],
  ],
  ['Card listing', [['/lots', 'Card lots', 'lots']]],
  [
    'Analytics',
    [
      ['/reports', 'Sales reports', 'reports'],
      ['/ads', 'Ad spend', 'ads'],
      ['/youtube', 'YouTube', 'youtube'],
      ['/tiktok', 'TikTok ads', 'shop'],
    ],
  ],
] as const;
type Scope = 'all' | Channel;
type Read<T> = { result?: T; failed?: boolean; refreshing?: boolean; at: number };
const OPS_SNAP_PREFIX = 'lotlister.opsSnap.v1:';
function readOpsSnap<T>(kind: string, key: string): Read<T> | null {
  try {
    const raw = window.sessionStorage.getItem(`${OPS_SNAP_PREFIX}${kind}:${key}`);
    return raw ? (JSON.parse(raw) as Read<T>) : null;
  } catch {
    return null;
  }
}
function writeOpsSnap<T>(kind: string, key: string, value: Read<T>) {
  try {
    window.sessionStorage.setItem(`${OPS_SNAP_PREFIX}${kind}:${key}`, JSON.stringify(value));
  } catch {
    // Ignore quota/storage errors.
  }
}
function useSources<T extends Queue | Catalog>(kind: 'queue' | 'catalog', keys: string, cycle: number) {
  const [state, setState] = useState<Record<string, Read<T>>>({});
  const seen = useRef<Record<string, number>>({});
  useEffect(() => {
    if (!keys) return;
    const controller = new AbortController();
    const force = cycle > 0 ? '&refresh=1' : '';
    for (const key of keys.split(',')) {
      if (seen.current[key] === cycle) continue;
      const snap = cycle === 0 ? readOpsSnap<T>(kind, key) : null;
      setState((s) => {
        const existing = s[key]?.result ? s[key] : snap?.result ? snap : null;
        return {
          ...s,
          [key]: existing ? { ...existing, refreshing: true } : { at: 0, refreshing: true },
        };
      });
      fetch('/api/operations?kind=' + kind + '&source=' + key + force, { cache: 'no-store', signal: controller.signal })
        .then(async (r) => {
          if (!r.ok) throw new Error();
          return r.json();
        })
        .then((result) => {
          if (!controller.signal.aborted) {
            seen.current[key] = cycle;
            const entry: Read<T> = { result, refreshing: false, at: Date.now() };
            writeOpsSnap(kind, key, entry);
            setState((s) => ({ ...s, [key]: entry }));
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState((s) =>
              s[key]?.result
                ? { ...s, [key]: { ...s[key], refreshing: false } }
                : { ...s, [key]: { failed: true, refreshing: false, at: Date.now() } },
            );
          }
        });
    }
    return () => controller.abort();
  }, [kind, keys, cycle]);
  return state;
}
function useStateForStore() {
  const path = usePathname();
  const { username } = useUser();
  const [scope, setScope] = useState<Scope>('all');
  const [cycle, reload] = useState(0);
  const [progress, put] = useState<Progress>({});
  const [storageError, storageWarning] = useState(false);
  const key = 'lotlister.plan.1.' + username;
  useEffect(() => {
    function read() {
      try {
        put(JSON.parse(localStorage.getItem(key) || '{}') || {});
      } catch {
        storageWarning(true);
      }
    }
    read();
    window.addEventListener('storage', read);
    return () => window.removeEventListener('storage', read);
  }, [key]);
  function save(p: Progress) {
    let next = { ...progress, ...p };
    try {
      next = { ...JSON.parse(localStorage.getItem(key) || '{}'), ...p };
      localStorage.setItem(key, JSON.stringify(next));
      storageWarning(false);
    } catch {
      storageWarning(true);
    }
    put(next);
  }
  const queuePage = ['/', '/ops/orders', '/ops/production'].includes(path);
  const products = path === '/ops/products';
  const shopOnly = path === '/ops/inventory';
  const [compare, requestComparison] = useState(false);
  const allCatalog = products || (path === '/' && compare);
  const q = useSources<Queue>('queue', queuePage ? stores.join(',') : '', cycle);
  const c = useSources<Catalog>(
    'catalog',
    allCatalog ? stores.join(',') : shopOnly || path === '/' ? 'shopify' : '',
    cycle,
  );
  const selection = scope === 'all' ? stores : [scope];
  const orders = useMemo(
    () => stores.filter((s) => scope === 'all' || s === scope).flatMap((s) => q[s]?.result?.orders || []),
    [q, scope],
  );
  const rows = useMemo(() => demands(orders, progress), [orders, progress]);
  const listings = useMemo(() => compareListings(stores.flatMap((s) => c[s]?.result?.items || [])), [c]);
  const stock = c.shopify?.result?.stock;
  const selected = queuePage ? selection : shopOnly ? (['shopify'] as Channel[]) : stores;
  const feed = queuePage ? q : c;
  const warnings = selected.flatMap((s) =>
    feed[s]?.failed
      ? [channels[s] + ' unavailable. Check the connection in Settings or refresh.']
      : (feed[s]?.result?.warnings || []).map((msg) => channels[s] + ' · ' + msg),
  );
  const loading = selected.filter((s) => !feed[s]?.at || feed[s]?.refreshing);
  const available = selected.filter((s) => feed[s]?.result);
  const timestamps = available.map((s) => feed[s].at);
  const at = timestamps.length ? Math.min(...timestamps) : 0;
  useEffect(() => {
    if (!queuePage && !shopOnly && !products) return;
    const check = () => {
      if (!document.hidden && !document.querySelector('dialog[open]') && at && Date.now() - at > 300000)
        reload((n) => n + 1);
    };
    const timer = setInterval(check, 60000);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [at, queuePage, shopOnly, products]);
  return {
    scope,
    setScope,
    queuePage,
    cycle,
    refresh: () => reload((n) => n + 1),
    at,
    orders,
    rows,
    save,
    warnings,
    loading,
    available,
    stock,
    listings,
    compare,
    requestComparison,
    c,
    storageError,
    today: dateKey(new Date()),
  };
}
const StoreContext = createContext<ReturnType<typeof useStateForStore> | null>(null);
export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('Missing store context');
  return ctx;
}
export function Workspace({ children }: { children: ReactNode }) {
  const path = usePathname();
  if (path.startsWith('/lots/') || path === '/privacy')
    return <div className="min-h-screen flex flex-col">{children}</div>;
  return <Shell>{children}</Shell>;
}
function Shell({ children }: { children: ReactNode }) {
  const path = usePathname(),
    { open } = useCommandPalette(),
    { username } = useUser();
  const store = useStateForStore();
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    setMenu(false);
  }, [path]);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, []);
  const row = ([href, label, icon]: readonly [string, string, Parameters<typeof Icon>[0]['name']]) => (
    <div key={href} className={'navrow ' + (path === href ? 'isActive' : '')}>
      <Link href={href} aria-current={path === href ? 'page' : undefined} onClick={() => setMenu(false)}>
        <Icon name={icon} size={19} />
        {label}
        {href === '/ops/orders' && store.queuePage && !store.loading.length && store.available.length > 0 && (
          <small>{store.orders.length}</small>
        )}
      </Link>
      {href === '/lots' && path !== '/lots' && (
        <Link className="addlot" aria-label="Create a new lot" href="/lots?new=1" onClick={() => setMenu(false)}>
          <Icon name="plus" />
        </Link>
      )}
    </div>
  );
  return (
    <StoreContext.Provider value={store}>
      <div className="ll-frame">
        <div className={'ll shell ' + (menu ? 'menuHold' : '')}>
          <aside id="rail">
            <div className="logoLink">
              <Logo href="/" />
            </div>
            <div id="navlist">
              {groups.map(([name, links]) => (
                <nav className="navgroup" key={name} aria-label={name}>
                  <div className="cap">{name}</div>
                  {links.map(row)}
                </nav>
              ))}
            </div>
            <div id="railbottom">
              {row(['/settings', 'Settings', 'gear'])}
              <div className="acct">
                <span className="avatar">{username?.slice(0, 2).toUpperCase()}</span>
                <div>
                  {username}
                  <small>Store workspace</small>
                </div>
              </div>
            </div>
          </aside>
          <div id="shade" hidden={!menu} onClick={() => setMenu(false)} />
          <div id="workspace">
            <div className="mast">
              <button id="burger" aria-label="Open menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
                <Icon name="menu" size={21} />
              </button>
              {store.queuePage ? (
                <label className="channelSelect">
                  <Icon name="shop" size={19} />
                  <select
                    aria-label="Sales channel"
                    value={store.scope}
                    onChange={(e) => store.setScope(e.target.value as Scope)}
                  >
                    <option value="all">All stores</option>
                    {stores.map((s) => (
                      <option key={s} value={s}>
                        {channels[s]}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="org">
                  <Icon name="shop" size={19} />
                  {path === '/lots'
                    ? 'Card listing'
                    : path === '/ops/inventory'
                      ? 'Shopify'
                      : path === '/settings'
                        ? 'Account'
                        : path === '/youtube'
                          ? 'YouTube'
                          : path === '/tiktok'
                            ? 'TikTok'
                            : path === '/reports' || path === '/ads'
                              ? 'Analytics'
                              : 'All stores'}
                </div>
              )}
              <button className="finder" onClick={open} aria-label="Search LotLister">
                <span data-icon="search">
                  <Icon name="search" />
                </span>
                <span>Search orders, products, lots</span>
                <kbd>Ctrl K</kbd>
              </button>
              <div className="righttop">
                {(store.queuePage || path.startsWith('/ops/')) && (
                  <button
                    className={'sync' + (store.loading.length ? ' is-spinning' : '')}
                    onClick={store.refresh}
                    title="Refresh store data"
                    aria-label="Refresh store data"
                  >
                    <svg
                      width="17"
                      height="17"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path d="M20 12a8 8 0 1 1-2-5L20 9M20 3v6h-6" />
                    </svg>
                    <span>Refresh</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
        <div className="ll-account">
          <AccountMenu />
        </div>
        <div className="ll-body">{children}</div>
      </div>
    </StoreContext.Provider>
  );
}
