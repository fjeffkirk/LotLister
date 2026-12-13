'use client';

import { useEffect, useState, Fragment } from 'react';
import {
  platforms,
  names,
  dayLabel,
  money,
  rates,
  overview,
  byPlatform,
  platformDay,
  byEntity,
  adCoverage,
  sortMetric,
  type SortMetric,
  empty,
  type Performance,
  type Platform,
  type Result,
  type Measures,
  type Value,
} from '@/lib/ad-performance/report';
import './ads.css';

function statuses(source: Result, missing: boolean, partial = false) {
  if (source.stale) return 'Stale';
  if (!source.data || missing) return 'Missing';
  if (partial) return 'Partial';
  return 'Current';
}
function Badge({ status }: { status: string }) {
  return (
    <span className="ap-health" data-state={status}>
      {status}
    </span>
  );
}
function last(source: Result) {
  const date = source.at
    ? new Date(source.at).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'America/New_York',
      }) + ' ET'
    : '';
  return [source.issue, date, source.data?.zone.replaceAll('_', ' ')].filter(Boolean).join(' · ');
}
const missing = (m: Measures) => m.spend === null && m.purchases === null && m.sales === null;
function status(source: Result, m: Measures) {
  return statuses(source, missing(m), m.spend === null || m.sales === null || m.purchases === null);
}
function Metrics({ m, k }: { m: Measures; k: Platform }) {
  const { cpa, roas } = rates(m);
  return (
    <>
      <td data-label="Spend">{money(m.spend)}</td>
      <td data-label="Purchases">{m.purchases?.toLocaleString('en-US') ?? '—'}</td>
      <td data-label="Attributed sales">{money(m.sales, k === 'shop')}</td>
      <td data-label="CPA">{money(cpa)}</td>
      <td data-label="ROAS" className="ap-return">
        {roas === null ? '—' : roas.toFixed(2) + '×'}
      </td>
    </>
  );
}
function Columns({ label }: { label: string }) {
  return (
    <thead>
      <tr>
        <th scope="col">{label}</th>
        {['Spend', 'Purchases', 'Attributed sales', 'CPA', 'ROAS'].map((n) => (
          <th key={n} scope="col">
            {n}
          </th>
        ))}
      </tr>
    </thead>
  );
}
function Label({ k }: { k: Platform }) {
  return <span className={'ap-name ap-' + k}>{names[k]}</span>;
}
function DailyBars({ days, values }: { days: string[]; values: Value[] }) {
  const top = Math.max(1, ...values.map((v) => Math.abs(v ?? 0)));
  return (
    <div className="ap-bars" aria-hidden="true">
      {values.map((v, i) => (
        <span
          key={days[i]}
          title={dayLabel(days[i]) + ' · ' + (v === null ? 'Unavailable' : money(v))}
          className={v === null ? 'gap' : ''}
        >
          {v !== null && (
            <i
              className={v < 0 ? 'negative' : ''}
              style={{ height: Math.max(2, (Math.abs(v) * 100) / top) + '%' }}
            />
          )}
        </span>
      ))}
    </div>
  );
}
function Comparison({ report, days }: { report: Performance; days: string[] }) {
  const total = overview(report, days);
  const daily = days.map((day) => ({ day, ...overview(report, [day]) }));
  const net = report.sources.net;
  const anyStale = platforms.some((p) => report.sources[p].stale);
  return (
    <section aria-label="Store totals" className="ap-totals">
      <div className="ap-summaries">
        <article>
          <div>
            Combined spend{' '}
            <Badge status={anyStale ? 'Stale' : total.spend === null ? 'Missing' : 'Current'} />
          </div>
          <strong>{money(total.spend)}</strong>
          <p>
            {total.spend === null
              ? 'Needs current spend from all three platforms.'
              : 'X Ads, Meta and Shop Campaigns'}
          </p>
          <DailyBars days={days} values={daily.map((d) => d.spend)} />
        </article>
        <article>
          <div>
            Shopify net sales <Badge status={statuses(net, total.net === null)} />
          </div>
          <strong>{money(total.net)}</strong>
          <p>{last(net) || 'All Shopify sales channels'}</p>
          <DailyBars days={days} values={daily.map((d) => d.net)} />
        </article>
      </div>
      <details>
        <summary>Daily spend and Shopify net sales</summary>
        <div className="ap-scroll">
          <table aria-label="Daily store totals">
            <thead>
              <tr>
                <th>Day</th>
                <th>Combined spend</th>
                <th>Shopify net sales</th>
              </tr>
            </thead>
            <tbody>
              {daily
                .slice()
                .reverse()
                .map((d) => (
                  <tr key={d.day}>
                    <th>{dayLabel(d.day)}</th>
                    <td>{money(d.spend)}</td>
                    <td>{money(d.net)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
const ranking = {
  spend: 'Highest spend',
  purchases: 'Most purchases',
  sales: 'Highest sales',
  cpa: 'Lowest CPA',
  roas: 'Highest ROAS',
};
function Breakdown({ report, days }: { report: Performance; days: string[] }) {
  const [group, groupBy] = useState<'ad' | 'day' | 'campaign'>('ad');
  const [network, select] = useState<Platform | 'all'>('all');
  const [open, toggle] = useState<string | null>(null);
  const [query, search] = useState('');
  const [order, sort] = useState<SortMetric>('spend');
  const isAd = group === 'ad';
  const available = platforms.filter((k) => !isAd || k !== 'shop');
  const selected = available.filter((k) => network === 'all' || k === network);
  const term = query.trim().toLowerCase();
  const entities =
    group === 'day'
      ? []
      : selected
          .flatMap((k) => byEntity(report.sources[k], days, group).map((c) => ({ ...c, k })))
          .filter(({ name, id, parent }) =>
            [
              name,
              id,
              parent?.campaignName,
              parent?.campaignId,
              parent?.groupName,
              parent?.groupId,
              parent?.postId,
            ].some((v) => v?.toLowerCase().includes(term)),
          )
          .sort(sortMetric(order));
  return (
    <section className="ap-panel">
      <div className="ap-row">
        <div className="ap-choices" role="group" aria-label="Breakdown">
          {(['ad', 'campaign', 'day'] as const).map((v) => (
            <button
              type="button"
              key={v}
              aria-pressed={group === v}
              onClick={() => {
                if (v === 'ad' && network === 'shop') select('all');
                groupBy(v);
                toggle(null);
                search('');
              }}
            >
              By {v}
            </button>
          ))}
        </div>
        <div className="ap-filters">
          {group !== 'day' && (
            <>
              <input
                type="search"
                value={query}
                aria-label={isAd ? 'Search ads' : 'Search campaigns'}
                placeholder={isAd ? 'Ad, campaign or ID' : 'Find a campaign'}
                onChange={(e) => search(e.target.value)}
              />
              <select aria-label="Sort by" value={order} onChange={(e) => sort(e.target.value as SortMetric)}>
                {Object.entries(ranking).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </>
          )}
          <select
            value={network}
            onChange={(e) => select(e.target.value as typeof network)}
            aria-label="Platform"
          >
            <option value="all">{isAd ? 'X Ads + Meta' : 'All platforms'}</option>
            {available.map((k) => (
              <option key={k} value={k}>
                {names[k]}
              </option>
            ))}
          </select>
        </div>
      </div>
      {isAd && (
        <>
          <p>
            Individual ads from the X Ads API and Meta Marketing API. See Shop Campaigns under{' '}
            <strong>By campaign</strong>.
          </p>
          {selected.map((k) => {
            const state = adCoverage(report.sources[k], days);
            if (state === 'Current') return null;
            return (
              <p className="ap-coverage" key={k}>
                <Label k={k} /> <Badge status={state} />{' '}
                {state === 'Partial'
                  ? 'Ad spend does not cover all days or match campaign totals.'
                  : state === 'Stale'
                    ? 'Showing the last available ad figures.'
                    : report.sources[k].issue ||
                      (report.sources[k].data?.adsRetryAt
                        ? 'Ad details unavailable. Retry scheduled.'
                        : 'No ad details for these dates.')}
              </p>
            );
          })}
        </>
      )}
      <div className="ap-scroll" tabIndex={0} role="region" aria-label="Breakdown metrics">
        <table aria-label={'Performance by ' + group}>
          <Columns
            label={group === 'day' ? 'Day / platform' : isAd ? 'Ad / campaign' : 'Campaign / platform'}
          />
          <tbody>
            {group === 'day' ? (
              days
                .slice()
                .reverse()
                .map((day) => (
                  <Fragment key={day}>
                    <tr className="ap-date">
                      <th scope="rowgroup" colSpan={6}>
                        {dayLabel(day)}
                      </th>
                    </tr>
                    {selected.map((k) => {
                      const source = report.sources[k],
                        m = platformDay(source, day);
                      const state = status(source, m);
                      return (
                        <tr key={k}>
                          <th scope="row">
                            <Label k={k} />
                            {state !== 'Current' && <Badge status={state} />}
                          </th>
                          <Metrics m={m} k={k} />
                        </tr>
                      );
                    })}
                  </Fragment>
                ))
            ) : entities.length ? (
              entities.map((c) => {
                const id = c.k + '/' + c.id,
                  expanded = open === id;
                const state = report.sources[c.k].stale
                  ? 'Stale'
                  : c.rows.length < days.length
                    ? 'Partial'
                    : status(report.sources[c.k], c);
                return (
                  <Fragment key={id}>
                    <tr>
                      <th scope="row">
                        <button
                          type="button"
                          className="ap-expand"
                          aria-expanded={expanded}
                          onClick={() => toggle(expanded ? null : id)}
                        >
                          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                          {c.name}
                        </button>
                        {c.parent && (
                          <small>
                            {c.parent.campaignName} / {c.parent.groupName}
                            <br />
                            Ad ID {c.id}
                            {c.parent.postId && (
                              <>
                                {' · '}
                                <a
                                  href={'https://x.com/i/status/' + c.parent.postId}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  View post
                                </a>
                              </>
                            )}
                          </small>
                        )}
                        <small>
                          <Label k={c.k} /> · {c.rows.length} of {days.length} days reported{' '}
                          {state !== 'Current' && <Badge status={state} />}
                        </small>
                      </th>
                      <Metrics m={c} k={c.k} />
                    </tr>
                    {expanded &&
                      days
                        .slice()
                        .reverse()
                        .map((day) => {
                          const m = c.rows.find((row) => row.day === day) ?? empty;
                          const state = status(report.sources[c.k], m);
                          return (
                            <tr key={day} className="ap-sub">
                              <th scope="row">
                                {dayLabel(day)} {state !== 'Current' && <Badge status={state} />}
                              </th>
                              <Metrics k={c.k} m={m} />
                            </tr>
                          );
                        })}
                  </Fragment>
                );
              })
            ) : (
              <tr>
                <td colSpan={6}>
                  {query ? 'No matching ' + group + 's.' : 'No ' + group + ' rows available for this period.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {group !== 'day' && (
        <p>Totals cover reported days. Select {isAd ? 'an ad' : 'a campaign'} to see daily results.</p>
      )}
    </section>
  );
}
export default function AdPerformance() {
  const [report, put] = useState<Performance | null>(null);
  const [error, fail] = useState('');
  const [period, choose] = useState(7);
  const [from, start] = useState('');
  const [until, end] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const res = await fetch('/api/ad-performance', { cache: 'no-store', signal: controller.signal });
        const body = await res.json();
        if (!res.ok) {
          put(null);
          fail(body.error || 'Reporting unavailable.');
          return;
        }
        put(body);
        fail('');
      } catch {
        if (!controller.signal.aborted) {
          put(null);
          fail('Reporting unavailable. Will retry automatically.');
        }
      }
    };
    void load();
    const refresh = () => {
      if (!document.hidden) void load();
    };
    const timer = setInterval(refresh, 300_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  const all = report?.days ?? [];
  const days = period
    ? all.slice(-period)
    : all.filter((day) => (!from || day >= from) && (!until || day <= until));
  const dates =
    days.length === 1
      ? dayLabel(days[0])
      : days.length
        ? dayLabel(days[0]) + ' to ' + dayLabel(days[days.length - 1])
        : '';
  return (
    <div className="ll ap">
      <main>
        <div className="pagehead">
          <div>
            <h1>Ad Performance</h1>
            <p>
              {days.length ? dates + ', ' + days[days.length - 1].slice(0, 4) + ' · ' : ''}Completed days ·
              USD
            </p>
          </div>
          <div className="ap-filters">
            {!period && (
              <>
                <input
                  aria-label="Start date"
                  type="date"
                  min={all[0]}
                  max={until || all.at(-1)}
                  value={from}
                  onChange={(e) => start(e.target.value)}
                />
                <input
                  aria-label="End date"
                  type="date"
                  min={from || all[0]}
                  max={all.at(-1)}
                  value={until}
                  onChange={(e) => end(e.target.value)}
                />
              </>
            )}
            <select
              aria-label="Date range"
              value={period}
              onChange={(e) => {
                choose(+e.target.value);
                if (!+e.target.value) {
                  start(days[0]);
                  end(days.at(-1)!);
                }
              }}
            >
              <option value={1}>Yesterday</option>
              {[3, 7, 14, 30].map((n) => (
                <option key={n} value={n}>
                  Last {n} days
                </option>
              ))}
              <option value={0}>Custom dates</option>
            </select>
          </div>
        </div>
        {error ? (
          <p role="alert">{error}</p>
        ) : !report ? (
          <p role="status">Loading performance…</p>
        ) : !days.length ? (
          <p role="alert">Choose a completed date within the last 30 days.</p>
        ) : (
          <>
            <Comparison days={days} report={report} />
            <section className="ap-panel">
              <div className="ap-row">
                <h2>By platform</h2>
                <span>Scheduled daily at 6 a.m. ET</span>
              </div>
              <div className="ap-scroll" tabIndex={0} role="region" aria-label="Platform metrics">
                <table aria-label="Performance by platform">
                  <Columns label="Platform / last successful sync" />
                  <tbody>
                    {platforms.map((k) => {
                      const source = report.sources[k];
                      const m = byPlatform(source, days);
                      const reported = days.filter((d) => !missing(platformDay(source, d))).length;
                      const state =
                        reported && reported < days.length && !source.stale ? 'Partial' : status(source, m);
                      return (
                        <tr key={k}>
                          <th scope="row">
                            <Label k={k} />
                            <Badge status={state} />
                            <small>
                              {last(source)}
                              {reported > 0 && reported < days.length
                                ? ' · ' + reported + ' of ' + days.length + ' days'
                                : ''}
                            </small>
                          </th>
                          <Metrics m={m} k={k} />
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p>
                Multiple platforms can claim the same order. Only spend is combined. Shopify net sales include
                all store channels.
              </p>
            </section>
            <Breakdown days={days} report={report} />
            <div className="ap-note">
              Each day follows the account’s time zone. Platforms may revise recent results. CPA is spend per
              purchase. ROAS is attributed sales divided by spend. A dash means missing data or an undefined
              ratio. Stale figures are excluded from the store totals.
            </div>
          </>
        )}
      </main>
    </div>
  );
}
