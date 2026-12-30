'use client';
import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import {
  batches,
  channels,
  dateLabel,
  onDemand,
  orderCount,
  money,
  sum,
  stores,
  type Channel,
} from '@/lib/operations';
import type { DashboardData } from '@/lib/dashboard-types';
import { useStore } from '@/components/ops/Workspace';
import { Head, Photo, Status, StoreName, Variant, tints } from '@/components/ops/Ui';
import { Icon } from '@/components/ops/Icon';

const periods = {
  '1d': 'Today',
  yesterday: 'Yesterday',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  custom: 'Custom dates',
};
type Period = keyof typeof periods;
const metrics = ['Sales', 'Orders', 'Items sold', 'Card Sales', 'Est. profit'];
const isMoneyMetric = (index: number) => index === 0 || index === 3 || index === 4;
const metricValue = (index: number, v: number) => (isMoneyMetric(index) ? money(v) : v.toLocaleString());
const offset = (day: string, n: number) =>
  new Date(Date.parse(day + 'T00:00Z') + n * 86400000).toISOString().slice(0, 10);

const OVERVIEW_SNAP_PREFIX = 'lotlister.overviewDash.v3:';
type PartialDash = Partial<DashboardData>;

function readDashSnap(query: string): PartialDash | null {
  try {
    const raw = window.sessionStorage.getItem(OVERVIEW_SNAP_PREFIX + query);
    return raw ? (JSON.parse(raw) as PartialDash) : null;
  } catch {
    return null;
  }
}

function writeDashSnap(query: string, snap: PartialDash) {
  try {
    window.sessionStorage.setItem(OVERVIEW_SNAP_PREFIX + query, JSON.stringify(snap));
  } catch {
    // Ignore storage errors.
  }
}

type Figures = {
  daily: number[];
  dailyOrders?: number[];
  dailyUnits?: number[];
  dailyProfit?: number[];
  dailyCardSales?: number[];
  cardSales?: number;
  unclassifiedSales?: number;
  orders: number;
  units: number;
  revenue: number;
  profit: number;
  adSpend?: number;
  productProfit?: number;
  itemCost?: number;
  marketplaceFees?: number | null;
  postage?: number;
  defaultCostLines?: number;
};

function chartData(data: PartialDash | null) {
  const values: Partial<Record<Channel, { now: Figures; prior?: Figures }>> = {};
  if (data?.shopify?.status === 'ok' && data.shopify.data.state === 'ok') {
    const s = data.shopify.data.focus;
    if (s) {
      values.shopify = {
        now: { ...s, profit: s.net, productProfit: s.revenue - s.shipping - s.itemCost, adSpend: s.adSpend, dailyProfit: s.dailyProfit || [] },
        prior: s.prior && {
          ...s.prior,
          profit: s.prior.net,
          daily: s.prior.daily || [],
          dailyProfit: s.prior.dailyProfit || [],
        },
      };
    }
  }
  if (data?.sales?.status === 'ok') {
    const s = data.sales.data.focus?.summary,
      p = data.sales.data.prior;
    if (s) {
      values.ebay = {
        now: { ...s, revenue: s.gross, profit: s.estimatedProfit ?? 0, marketplaceFees: s.productFees, adSpend: s.productAdFees ?? 0, dailyProfit: s.dailyProfit || [] },
        prior: p && {
          ...p,
          revenue: p.gross,
          profit: p.estimatedProfit ?? 0,
          daily: p.daily || [],
          dailyProfit: p.dailyProfit || [],
        },
      };
    }
  }
  if (data?.etsy?.status === 'ok' && data.etsy.data.state === 'ok') {
    const e = data.etsy.data,
      p = e.prior;
    values.etsy = {
      now: {
        ...e,
        daily: e.dailyWithShipping || e.daily,
        dailyProfit: e.dailyProfit || [],
        revenue: e.revenue + e.shipping,
        profit: e.profit ?? 0,
        marketplaceFees: e.productPlatformFees,
        adSpend: e.productAdSpend ?? 0,
      },
      prior: p && {
        ...p,
        revenue: p.revenue + (p.shipping || 0),
        profit: p.profit ?? 0,
        daily: p.daily || [],
        dailyProfit: p.dailyProfit || [],
      },
    };
  }
  return values;
}

function compactAxis(v: number, asMoney: boolean): string {
  const sign = v < 0 ? '-' : '';
  const body = Math.abs(v).toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  return `${sign}${asMoney ? '$' : ''}${body}`;
}

function Trend({
  current,
  prior,
  start,
  metric,
  pulsing = false,
}: {
  current: number[];
  prior: number[];
  start: string;
  metric: number;
  pulsing?: boolean;
}) {
  const [hover, highlight] = useState<number | null>(null);
  const asMoney = isMoneyMetric(metric);
  const all = [...current, ...prior, 0];
  const rawMax = Math.max(...all);
  const rawMin = Math.min(...all);
  const span = Math.max(rawMax - rawMin, asMoney ? 1 : 4);
  const step = Math.pow(10, Math.floor(Math.log10(span)) - 1);
  const unit = Math.max(step, asMoney ? 0.25 : 1);
  const top = Math.max(0, Math.ceil(rawMax / (unit * 4)) * unit * 4);
  const bottom = rawMin < 0 ? Math.floor(rawMin / (unit * 4)) * unit * 4 : 0;
  const range = Math.max(top - bottom, asMoney ? 1 : 4);

  const x = (i: number) => (current.length === 1 ? 320 : 64 + (548 * i) / (current.length - 1));
  const y = (v: number) => 190 - (165 * (v - bottom)) / range;
  const zeroY = y(0);
  const points = (a: number[]) => a.map((n, i) => x(i) + ',' + y(n)).join(' ');
  const index = hover != null && hover < current.length ? hover : null;
  const ticks = Array.from({ length: Math.min(7, current.length) }, (_, i) =>
    Math.round(((current.length - 1) * i) / Math.max(1, Math.min(6, current.length - 1))),
  );
  return (
    <div className={'plot' + (pulsing ? ' is-pulsing' : '')}>
      <svg
        viewBox="0 0 646 227"
        role="img"
        aria-label={metrics[metric] + ' by day'}
        onMouseLeave={() => highlight(null)}
      >
        <defs>
          <linearGradient id="fill" x2="0" y2="1">
            <stop stopColor="#558bff" stopOpacity=".37" />
            <stop offset="1" stopColor="#4875ee" stopOpacity=".02" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3, 4].map((i) => {
          const val = bottom + (i * range) / 4;
          return (
            <g key={i}>
              <line x1={64} x2={612} y1={y(val)} y2={y(val)} stroke="#2c3441" />
              <text x={54} y={y(val) + 4} textAnchor="end">
                {compactAxis(val, asMoney)}
              </text>
            </g>
          );
        })}
        {bottom < 0 && <line x1={64} x2={612} y1={zeroY} y2={zeroY} stroke="#44516b" strokeDasharray="3 3" />}
        {ticks.map((i, k) => (
          <text
            key={k}
            x={x(i)}
            y={214}
            textAnchor="middle"
            className={ticks.length > 4 && k % 2 && !(k === ticks.length - 1) ? 'hideSmall' : ''}
          >
            {dateLabel(offset(start, i))}
          </text>
        ))}
        {prior.length > 0 && (
          <polyline points={points(prior)} fill="none" stroke="#8491a6" strokeDasharray="6 6" strokeWidth="2" />
        )}
        <polygon
          points={'64,' + zeroY + ' ' + points(current) + ' 612,' + zeroY}
          fill={current.length > 1 ? 'url(#fill)' : 'none'}
        />
        <polyline points={points(current)} fill="none" stroke="#74a3ff" strokeWidth="3" strokeLinejoin="round" />
        {current.map((v, i) => {
          const priorVal = prior[0] || 0;
          const priorTop = Math.min(y(priorVal), zeroY);
          const priorHeight = Math.abs(zeroY - y(priorVal));
          const currTop = Math.min(y(v), zeroY);
          const currHeight = Math.abs(zeroY - y(v));
          return (
            <g
              key={i}
              className="point"
              tabIndex={0}
              role="img"
              aria-label={dateLabel(offset(start, i)) + ' ' + metricValue(metric, v)}
              onFocus={() => highlight(i)}
              onBlur={() => highlight(null)}
              onMouseEnter={() => highlight(i)}
              onClick={() => highlight(i)}
            >
              {current.length === 1 && (
                <>
                  <rect x={222} width={72} y={priorTop} height={priorHeight} fill="#6c7c9a" rx={5} />
                  <rect
                    x={338}
                    width={72}
                    y={currTop}
                    height={currHeight}
                    fill={v < 0 ? '#e06c75' : '#6797fa'}
                    rx={5}
                  />
                </>
              )}
              {current.length > 1 && (
                <circle
                  cx={x(i)}
                  cy={y(v)}
                  r={current.length < 15 || index === i ? 4 : 0}
                  fill={v < 0 ? '#e06c75' : '#88b0ff'}
                  stroke="#141820"
                  strokeWidth="2"
                />
              )}
              <rect
                x={x(i) - 274 / Math.max(1, current.length - 1)}
                y={8}
                width={548 / Math.max(1, current.length - 1)}
                height={184}
                fill="transparent"
              />
            </g>
          );
        })}
        {index !== null && (
          <g pointerEvents="none" transform={'translate(' + Math.max(65, Math.min(456, x(index) - 80)) + ',14)'}>
            <rect width="160" height="69" rx="8" fill="#242e41" stroke="#44516b" />
            <text x="12" y="18">
              {dateLabel(offset(start, index))}
            </text>
            <text x="12" y="38" style={{ fill: 'white', fontWeight: 600 }}>
              {metricValue(metric, current[index])}
            </text>
            <text x="12" y="56">
              Prior {metricValue(metric, prior[index] || 0)}
            </text>
          </g>
        )}
      </svg>
    </div>
  );
}

export default function Home() {
  const {
    today,
    scope,
    cycle,
    orders,
    rows,
    stock,
    available,
    setScope,
    compare,
    requestComparison,
    listings,
    c,
    loading,
  } = useStore();
  const [range, setRange] = useState<Period>('1d');
  const [from, changeFrom] = useState(offset(today, -6)),
    [to, changeTo] = useState(today);
  const [data, setData] = useState<PartialDash | null>(null);
  const [pendingStores, setPendingStores] = useState<Channel[]>([]);
  const [error, fail] = useState(false),
    [metric, setMetric] = useState(0);
  const dataRef = useRef<PartialDash | null>(null);
  const lastQueryRef = useRef<string>('');
  const custom = range === 'custom';
  const end = custom ? to : range === 'yesterday' ? offset(today, -1) : today;
  const start = custom ? from : offset(end, 1 - (parseInt(range) || 1));
  const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
  const valid = days >= 1 && days <= 366 && end <= today;
  const query = custom ? 'from=' + from + '&to=' + to : 'range=' + range;

  useEffect(() => {
    const ctrl = new AbortController();
    fail(false);
    if (!valid) {
      dataRef.current = null;
      setData(null);
      setPendingStores([]);
      return;
    }

    // Hydrate immediately from sessionStorage snapshot on range change / page refresh so numbers paint at 0ms.
    if (lastQueryRef.current !== query) {
      const snap = readDashSnap(query);
      lastQueryRef.current = query;
      dataRef.current = snap;
      setData(snap);
    }

    const targets: Channel[] = scope === 'all' ? [...stores] : [scope];
    setPendingStores(targets);
    const refreshParam = cycle > 0 ? '&refresh=1' : '';
    const tz = new Date().getTimezoneOffset();
    let failedCount = 0;

    Promise.all(
      targets.map((ch) =>
        fetch(`/api/dashboard?channel=${ch}&tz=${tz}&${query}${refreshParam}`, {
          signal: ctrl.signal,
          cache: 'no-store',
        })
          .then((r) => r.json())
          .then((b) => {
            if (!b.success) throw new Error();
            if (ctrl.signal.aborted) return;
            const merged: PartialDash = { ...(dataRef.current ?? {}), ...(b.data as PartialDash) };
            dataRef.current = merged;
            writeDashSnap(query, merged);
            setData(merged);
          })
          .catch(() => {
            if (ctrl.signal.aborted) return;
            failedCount += 1;
            if (failedCount === targets.length && !dataRef.current) fail(true);
          })
          .finally(() => {
            if (!ctrl.signal.aborted) {
              setPendingStores((prev) => prev.filter((item) => item !== ch));
            }
          }),
      ),
    );

    return () => {
      ctrl.abort();
    };
  }, [cycle, query, scope, valid]);

  const byStore = chartData(data);
  const sources = scope === 'all' ? stores : [scope];
  const included = sources.filter((s) => byStore[s]);
  const missing = sources.filter((s) => !byStore[s] && !pendingStores.includes(s));
  const totals = (mode: 'now' | 'prior') => {
    const figures = included.map((s) => byStore[s]![mode]);
    const sums = ([0, 1, 2, 3, 4] as const).map((i) =>
      figures.reduce((n, x) => n + (x ? [x.revenue, x.orders, x.units, x.cardSales ?? 0, x.profit][i] : 0), 0),
    );
    const series = Array.from({ length: valid ? days : 0 }, (_, i) =>
      figures.reduce(
        (n, x) => n + (x ? [x.daily, x.dailyOrders, x.dailyUnits, x.dailyCardSales, x.dailyProfit][metric]?.[i] || 0 : 0),
        0,
      ),
    );
    return { sums, series };
  };
  const now = totals('now'),
    prior = totals('prior');
  const unclassifiedSales = included.reduce((n, s) => n + (byStore[s]!.now.unclassifiedSales || 0), 0);
  const estAdSpend = included.reduce((n, s) => n + (byStore[s]!.now.adSpend || 0), 0);
  const isSyncing = pendingStores.length > 0;
  const pendingNames = pendingStores.map((s) => channels[s]).join(', ');
  const opsSyncing = loading.length > 0;
  const canShow = !!data && !!included.length;
  const annualProfit =
    canShow && !isSyncing && missing.length === 0 && valid && lastQueryRef.current === query && Number.isFinite(now.sums[4])
      ? (now.sums[4] / days) * 365
      : null;
  const loaded = available.length > 0;
  const production = rows.filter((r) => !r.issue && r.family !== 'Pick & pack');
  const top = batches(production)
    .filter((rs) => sum(rs, 'start') > 0)
    .slice(0, 5);
  const attention = [
    ['Past due', 'clock', 'red', orderCount(rows.filter((r) => r.due && r.due < today))],
    ['Due today', 'calendar', 'amber', orderCount(rows.filter((r) => r.due === today))],
    ['Rush', 'bolt', 'violet', orders.filter((o) => o.rush).length],
    ['Review', 'warn', 'amber', orderCount(rows.filter((r) => r.issue))],
    [
      'Ready to pack',
      'box',
      'sky',
      orders.filter(
        (o) => !rows.some((r) => r.order.id === o.id && r.family !== 'Pick & pack' && r.start + r.printing > 0),
      ).length,
    ],
  ] as const;
  const compared = stores.every((s) => c[s]?.result);
  const report = '/reports?store=' + scope + '&' + query;
  return (
    <div className="ll">
      <main>
        <Head title="Store overview" desc={dateLabel(today, true) + ' · Eastern time'}>
          <label className="control">
            <Icon name="calendar" />
            <select aria-label="Report period" value={range} onChange={(e) => setRange(e.target.value as Period)}>
              {Object.entries(periods).map(([k, title]) => (
                <option key={k} value={k}>
                  {title}
                </option>
              ))}
            </select>
          </label>
          <Link className="primary" href="/ops/production">
            <Icon name="production" />
            Plan production
          </Link>
        </Head>
        {custom && (
          <div className="datebox">
            <label>
              From <input type="date" value={from} max={today} onChange={(e) => changeFrom(e.target.value)} />
            </label>
            <label>
              To <input type="date" value={to} max={today} onChange={(e) => changeTo(e.target.value)} />
            </label>
            {!valid && 'Choose 1 to 366 days through today.'}
          </div>
        )}
        <Status />
        {data && missing.length > 0 && (
          <div className="notice warn">
            Sales unavailable for {missing.map((s) => channels[s]).join(', ')}. Totals include only reporting
            stores.
          </div>
        )}
        <div className="panes">
          <section className="panel perf" aria-busy={isSyncing}>
            {isSyncing && <div className="loadbar" aria-hidden="true" />}
            <div className="kpis">
              {metrics.map((name, i) => {
                const delta =
                  i === 4
                    ? prior.sums[4] !== 0
                      ? ((now.sums[4] - prior.sums[4]) / Math.abs(prior.sums[4])) * 100
                      : null
                    : prior.sums[i] > 0
                      ? (now.sums[i] / prior.sums[i] - 1) * 100
                      : null;
                const profitSub =
                  i === 4 && canShow
                    ? delta == null
                      ? `Est. ads ${money(estAdSpend)}`
                      : `${delta > 0 ? '+' : ''}${delta.toFixed(1)}% · ads ${money(estAdSpend)}`
                    : null;
                const pulseCls = isSyncing ? ' is-pulsing' : '';
                return (
                  <button
                    key={name}
                    title={i === 3 ? "Collectible card merchandise sales; excluded from estimated product profit" : undefined}
                    aria-pressed={i === metric}
                    className={i === metric ? 'chosen' : ''}
                    onClick={() => setMetric(i)}
                  >
                    <span>{name}</span>
                    {!canShow && isSyncing ? (
                      <>
                        <span className="skel skel-lg" aria-hidden="true" />
                        <span className="skel skel-sm" aria-hidden="true" />
                      </>
                    ) : (
                      <>
                        <b className={(i === 4 && canShow && now.sums[4] < 0 ? 'negative' : '') + pulseCls}>
                          {canShow ? metricValue(i, now.sums[i]) : '—'}
                        </b>
                        <small className={(delta != null && delta < 0 ? 'negative' : '') + pulseCls}>
                          {!canShow
                            ? ''
                            : profitSub != null
                              ? profitSub
                              : delta == null
                                ? 'No prior sales'
                                : (delta > 0 ? '+' : '') + delta.toFixed(1) + '%'}
                        </small>
                      </>
                    )}
                  </button>
                );
              })}
            </div>
            {annualProfit != null && (
              <div className="profit-projection">
                <div>
                  <p className="projection-label">Annualized estimated profit</p>
                  <p className="projection-note">
                    {range === '1d' ? 'Today so far × 365' : days === 1 ? 'Selected day × 365' : 'Daily average × 365'}
                    {' · Run rate, not a forecast'}
                  </p>
                </div>
                <p className="projection-amount">{money(annualProfit)}</p>
              </div>
            )}
            {canShow && metric === 3 && (
              <div className="profit-projection" style={{display: 'block'}}>
                <p className="projection-label">Collectible card sales only</p>
                <p className="projection-note">Card merchandise receipts, not profit. Shipping and card acquisition cost are not included. Card sales are excluded from estimated product profit.</p>
                {unclassifiedSales > 0 && <p className="projection-note">{money(unclassifiedSales)} of unidentified merchandise is also excluded from estimated profit until classified.</p>}
              </div>
            )}
            {canShow && metric === 4 && (
              <div className="profit-projection" style={{ display: 'block' }}>
                <p className="projection-label">Before advertising: {money(now.sums[4] + estAdSpend)}</p>
                {included.map((id) => {
                  const f = byStore[id]!.now;
                  return <p key={id} className="projection-note">
                    {channels[id]}: {f.productProfit != null ? `product profit ${money(f.productProfit)} · ` : ''}
                    {f.itemCost != null ? `item cost ${money(f.itemCost)} · ` : ''}
                    {f.marketplaceFees != null ? `fees ${money(f.marketplaceFees)} · ` : ''}
                    {f.postage != null && f.postage !== 0 ? `estimated postage ${money(f.postage)} · ` : ''}
                    ads {money(f.adSpend ?? 0)} · estimated product profit {money(f.profit)}
                    {f.cardSales ? ` · card sales excluded ${money(f.cardSales)}` : ''}
                    {f.defaultCostLines ? ` · ${f.defaultCostLines} item lines use default margin` : ''}
                  </p>;
                })}
                {unclassifiedSales > 0 && <p className="projection-note">{money(unclassifiedSales)} unidentified marketplace merchandise is excluded pending classification.</p>}
                <p className="projection-note">Ads are period expenses, not per-item charges. Paid shipping is assumed to break even. Card sales and their allocated marketplace fees/refunds are excluded. Unknown marketplace merchandise is excluded until classified. Actual label costs and Shopify processing fees may be unavailable.</p>
              </div>
            )}
            {canShow ? (
              <Trend metric={metric} current={now.series} prior={prior.series} start={start} pulsing={isSyncing} />
            ) : isSyncing && valid ? (
              <div className="plotskel" aria-live="polite">
                <div className="plotskel-bars" aria-hidden="true">
                  {[38, 62, 48, 78, 56, 86, 68].map((h, i) => (
                    <span key={i} style={{ height: h + '%', animationDelay: i * 90 + 'ms' }} />
                  ))}
                </div>
                <div className="plotskel-note">
                  <span className="syncpill">
                    <i />
                    Loading {pendingNames}…
                  </span>
                </div>
              </div>
            ) : (
              <div className="empty">
                {!valid
                  ? 'Check dates'
                  : error || (data && !isSyncing)
                    ? 'Sales unavailable. Refresh to retry.'
                    : 'Loading sales…'}
              </div>
            )}
            <div className="plotfoot">
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <div className="chartkey">
                  <span>{valid ? dateLabel(start) + (days > 1 ? ' to ' + dateLabel(end) : '') : ''}</span>
                  <span>Previous period</span>
                </div>
                {isSyncing && canShow && (
                  <span className="syncpill" aria-live="polite">
                    <i />
                    Syncing {pendingNames}…
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <Link className="linker" href="/ads">
                  Est. ads {canShow ? money(estAdSpend) : ''} →
                </Link>
                <Link className="linker" href={report}>
                  Sales reports →
                </Link>
              </div>
            </div>
          </section>
          <section className="panel workcard" aria-busy={opsSyncing}>
            <div className="ph">
              <h2>Needs attention</h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {opsSyncing && (
                  <span className="syncpill">
                    <i />
                    Syncing…
                  </span>
                )}
                <Link className="linker" href="/ops/orders">
                  All orders →
                </Link>
              </div>
            </div>
            <div className="watch">
              {attention.slice(0, 4).map(([label, icon, color, n]) => (
                <Link key={label} className="watchrow" href={'/ops/orders?filter=' + encodeURIComponent(label)}>
                  <i className={'glyph ' + color}>
                    <Icon name={icon} />
                  </i>
                  <span>{label === 'Review' ? 'Orders to review' : label === 'Rush' ? 'Rush orders' : label}</span>
                  {loaded ? (
                    <b className={opsSyncing ? 'is-pulsing' : ''}>{n}</b>
                  ) : opsSyncing ? (
                    <span className="skel skel-num" aria-hidden="true" />
                  ) : (
                    <b>—</b>
                  )}
                  <Icon name="detail" />
                </Link>
              ))}
              {scope === 'all' || scope === 'shopify' ? (
                <Link className="watchrow" href="/ops/inventory">
                  <i className="glyph sky">
                    <Icon name="inventory" />
                  </i>
                  <span>Low stock · Shopify</span>
                  {stock ? (
                    <b className={c.shopify?.refreshing ? 'is-pulsing' : ''}>
                      {stock.filter((r) => !onDemand(r.title)).length}
                    </b>
                  ) : c.shopify?.refreshing ? (
                    <span className="skel skel-num" aria-hidden="true" />
                  ) : (
                    <b>—</b>
                  )}
                  <Icon name="detail" />
                </Link>
              ) : (
                <Link href="/ops/orders?filter=Ready%20to%20pack" className="watchrow">
                  <i className="glyph sky">
                    <Icon name="box" />
                  </i>
                  <span>Ready to pack</span>
                  {loaded ? (
                    <b className={opsSyncing ? 'is-pulsing' : ''}>{attention[4][3]}</b>
                  ) : opsSyncing ? (
                    <span className="skel skel-num" aria-hidden="true" />
                  ) : (
                    <b>—</b>
                  )}
                  <Icon name="detail" />
                </Link>
              )}
              {scope === 'all' &&
                (compare ? (
                  <Link className="watchrow" href="/ops/products?filter=Price%20differences">
                    <i className="glyph sky">
                      <Icon name="tag" />
                    </i>
                    <span>Price differences</span>
                    <b>
                      {compared
                        ? listings.filter((l) => l.different).length
                        : stores.some((s) => c[s]?.failed)
                          ? 'Partial'
                          : '…'}
                    </b>
                    <Icon name="detail" />
                  </Link>
                ) : (
                  <button className="watchrow" onClick={() => requestComparison(true)}>
                    <i className="glyph sky">
                      <Icon name="tag" />
                    </i>
                    <span>Check price differences</span>
                    <b />
                    <Icon name="detail" />
                  </button>
                ))}
            </div>
          </section>
          <section className="panel productpane" aria-busy={opsSyncing}>
            <div className="ph">
              <h2>Production queue</h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {opsSyncing && (
                  <span className="syncpill">
                    <i />
                    Syncing…
                  </span>
                )}
                <Link className="linker" href="/ops/production">
                  View all →
                </Link>
              </div>
            </div>
            <div className={'prodsummary' + (opsSyncing && loaded ? ' is-pulsing' : '')}>
              {loaded && (
                <>
                  <span>
                    <b>{orders.length}</b> open orders
                  </span>
                  <span>
                    <b>
                      {sum(
                        production.filter((r) => r.family === 'Caddies'),
                        'start',
                      )}
                    </b>{' '}
                    caddies to start
                  </span>
                  <span>
                    <b>
                      {sum(
                        production.filter((r) => r.family === 'Box Buddy'),
                        'start',
                      )}
                    </b>{' '}
                    clips to start
                  </span>
                </>
              )}
            </div>
            <div className="miniheader">
              <span>Product</span>
              <span>Pending</span>
              <span>To start</span>
            </div>
            {top.map((rs) => (
              <Link
                className={'miniprod' + (opsSyncing ? ' is-pulsing' : '')}
                key={rs[0].product}
                href={'/ops/production?q=' + encodeURIComponent(rs[0].name + ' ' + rs[0].variant)}
              >
                <div className="tiny">
                  <Photo src={rs[0].line.image} />
                  <div>
                    <strong>{rs[0].name}</strong>
                    <small>
                      <Variant item={rs[0]} />
                    </small>
                  </div>
                </div>
                <span>{sum(rs)}</span>
                <b>{sum(rs, 'start')}</b>
              </Link>
            ))}
            {!top.length && (
              opsSyncing && !loaded ? (
                <div aria-hidden="true">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="miniprod">
                      <div className="tiny">
                        <span className="skel" style={{ width: 39, height: 39, borderRadius: 8 }} />
                        <div style={{ flex: 1 }}>
                          <span className="skel" style={{ width: '62%', height: 14, display: 'block', marginBottom: 6 }} />
                          <span className="skel" style={{ width: '38%', height: 11, display: 'block' }} />
                        </div>
                      </div>
                      <span className="skel skel-num" />
                      <span className="skel skel-num" />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty">
                  {opsSyncing
                    ? 'Checking open orders…'
                    : loaded
                      ? 'No additional prints to start.'
                      : 'Orders unavailable.'}
                </div>
              )
            )}
          </section>
          <section className="panel" aria-busy={isSyncing}>
            <div className="ph">
              <h2>Sales by store</h2>
              {scope !== 'all' ? (
                <button className="linker" onClick={() => setScope('all')}>
                  Show all
                </button>
              ) : isSyncing ? (
                <span className="syncpill">
                  <i />
                  Syncing…
                </span>
              ) : (
                <small>{periods[range]}</small>
              )}
            </div>
            <div className="storebars">
              {sources.map((id) => {
                const s = byStore[id]?.now;
                const storePending = pendingStores.includes(id);
                return (
                  <button
                    className="shoprow"
                    key={id}
                    onClick={() => setScope(id)}
                    aria-label={'Filter to ' + channels[id]}
                  >
                    <div className="rline">
                      <StoreName id={id} />
                      {!s && storePending ? (
                        <>
                          <span className="skel skel-sub" aria-hidden="true" />
                          <span className="skel skel-val" aria-hidden="true" />
                        </>
                      ) : (
                        <>
                          <span className={storePending ? 'is-pulsing' : ''}>{s ? s.orders + ' orders' : ''}</span>
                          <b className={storePending ? 'is-pulsing' : ''}>{s ? money(s.revenue) : '—'}</b>
                        </>
                      )}
                    </div>
                    <div className={'railbar' + (!s && storePending ? ' is-loading' : storePending ? ' is-pulsing' : '')}>
                      <i
                        style={{
                          background: tints[id],
                          width: (s && now.sums[0] ? (100 * s.revenue) / now.sums[0] : 0) + '%',
                        }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
        <p className="fine">
          Sales include buyer-paid shipping before tax where available. Card Sales is collectible merchandise only, separate from estimated product profit. Est. profit excludes card and unidentified merchandise, uses product margins, allocated marketplace fees, estimated free postage and product ad spending. Paid shipping is assumed break-even; actual label costs and Shopify processing fees may be unavailable.
          Date filters apply to sales and profit. Open orders and production always show current outstanding work.
        </p>
      </main>
    </div>
  );
}
