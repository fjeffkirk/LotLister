'use client';
import { useState } from 'react';
import {
  action,
  age,
  change,
  count,
  link,
  muted,
  panel,
  pct,
  Pending,
  Picker,
  stamp,
  tabs,
  useRead,
  type Comparison,
  type Live,
  type Props,
} from './metrics';
const spans = ['15m', '60m', '24h', '48h'] as const;

function Chart({ row }: { row: Live['rows'][number] }) {
  const readings = (row.timeline ?? []).filter((r) => r.views != null);
  if (readings.length < 2) return <p className={muted}>Waiting for another reading.</p>;
  const y = readings.map((r) => Number(r.views)),
    lo = Math.min(...y),
    hi = Math.max(...y);
  const x = readings.map((r) => Date.parse(r.at)),
    from = x[0],
    to = x[x.length - 1];
  return (
    <figure>
      <div className="flex justify-between text-xs text-surface-300">
        <span>{stamp(readings[0].at)} ET</span>
        <span>{stamp(readings.at(-1)?.at)} ET</span>
      </div>
      <svg
        className="mt-2 h-28 w-full bg-white/[.02] rounded-lg"
        viewBox="0 0 640 108"
        preserveAspectRatio="none"
        role="img"
        aria-label={'View counts from ' + count(y[0]) + ' to ' + count(y.at(-1))}
      >
        {[14, 54, 94].map((n) => (
          <path key={n} d={'M0 ' + n + ' H640'} stroke="#304050" strokeDasharray="3 5" />
        ))}
        {readings.map((r, i) => (
          <circle
            key={r.at}
            cx={5 + (630 * (x[i] - from)) / (to - from || 1)}
            cy={hi === lo ? 54 : 94 - (80 * (y[i] - lo)) / (hi - lo)}
            r={readings.length > 70 ? 2.2 : 3.5}
            fill="#71d4fe"
          >
            <title>{stamp(r.at) + ' ET · ' + count(r.views) + ' views'}</title>
          </circle>
        ))}
      </svg>
      <figcaption className={muted}>
        Cumulative views · {count(y[0])} to {count(y.at(-1))} · {row.coverage.samples} readings available ·{' '}
        {row.coverage.estimatedMissed} estimated missing
        {readings.length < row.coverage.samples ? ' · sampled chart' : ''}
      </figcaption>
    </figure>
  );
}
const labels = {
  today: 'Today’s releases',
  olderShorts: 'Older Shorts',
  other: 'Other videos',
  catalog: 'Public catalog',
};
export function LivePanel({ ask, select, video, index }: Props) {
  const [span, setSpan] = useState<(typeof spans)[number]>('15m');
  const [mode, setMode] = useState<'Recent' | 'Catalog'>('Recent');
  const [offset, page] = useState(0);
  const {
    value: data,
    error,
    refresh,
  } = useRead<Live>(ask, { action: 'live', window: span, mode: mode.toLowerCase(), offset }, 45);
  const {
    value: detail,
    error: detailError,
    refresh: refreshDetail,
  } = useRead<Live>(ask, video ? { action: 'live', window: span, videoIds: [video.videoId] } : null, 45);
  const row = detail?.rows[0];
  return (
    <div className="space-y-4">
      <div className="flex justify-between gap-3 flex-wrap items-center">
        <h2 className="font-semibold text-white">Observed change in YouTube counts</h2>
        {tabs(spans, span, setSpan, 'Change window')}
      </div>
      {data?.groups && (
        <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
          {data.groups.map((g) => (
            <div key={g.name} className="panel p-3 sm:p-4">
              <div className={muted}>{labels[g.name]}</div>
              <div className="my-1 text-xl sm:text-2xl font-semibold text-sky-200 tabular-nums">
                {change(g.change)}
              </div>
              <div className={muted}>
                {g.covered} of {g.eligible} covered{g.provisional ? ' · ' + g.provisional + ' provisional' : ''}
              </div>
              {g.earliestFrom && (
                <div className={muted}>
                  {stamp(g.earliestFrom)} to {stamp(g.latestTo)} ET
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <p className={muted}>
        Changes include only videos with both readings. Windows can differ by polling interval. YouTube may revise
        counts. Studio Realtime estimates appear under Studio data.
      </p>
      <div className="grid grid-cols-1 xl:grid-cols-[1fr_1.2fr] gap-4 items-start">
        <section className={panel}>
          <Picker videos={index.videos} id={video?.videoId ?? ''} select={select} />
          {row ? (
            <>
              <div className="flex flex-wrap gap-x-6 gap-y-2">
                {[
                  [count(row.views), 'Views'],
                  [change(row.change.views), 'Change · ' + span],
                  [count(row.likes), 'Likes'],
                  [count(row.comments), 'Comments'],
                ].map(([v, k]) => (
                  <div key={k}>
                    <div className={muted}>{k}</div>
                    <div className="text-xl font-medium tabular-nums">{v}</div>
                  </div>
                ))}
              </div>
              <Chart row={row} />
              <p className={muted}>
                {row.visibility} · {row.state} · every {row.expectedMinutes} min ·{' '}
                {row.method || 'YouTube Data API'}
                <br />
                Observed {stamp(row.observedAt)} ET
                <br />
                {row.actualWindow.from
                  ? 'Change from ' + stamp(row.actualWindow.from) + ' to ' + stamp(row.actualWindow.to) + ' ET'
                  : 'No comparable starting reading for this interval.'}
              </p>
              <a
                className={link}
                target="_blank"
                rel="noreferrer"
                href={'https://studio.youtube.com/video/' + row.videoId + '/analytics/tab-overview/period-default'}
              >
                Open video in Studio
              </a>
            </>
          ) : video ? (
            <Pending error={detailError} />
          ) : (
            <p className={muted}>Waiting for verified uploads.</p>
          )}
        </section>
        <section className={panel}>
          <div className="flex gap-2 flex-wrap items-center justify-between">
            {tabs(
              ['Recent', 'Catalog'] as const,
              mode,
              (m) => {
                setMode(m);
                page(0);
              },
              'Video group',
            )}
            <button
              className={action}
              onClick={() => {
                refresh();
                refreshDetail();
              }}
            >
              Refresh
            </button>
          </div>
          {data?.coverage ? (
            <>
              <p className={muted}>
                {mode === 'Recent' ? 'First 72 hours' : 'All public uploads'} · Both readings for{' '}
                {data.coverage.hasEndpoints} of {data.coverage.returned} on this page · {data.coverage.matching}{' '}
                eligible
              </p>
              <div className="max-h-[32rem] overflow-auto divide-y divide-white/10">
                {data.rows.map((v) => (
                  <button
                    key={v.videoId}
                    onClick={() => select(v.videoId)}
                    className={
                      'grid grid-cols-[1fr_auto] gap-3 w-full items-center px-2 py-3 text-left hover:bg-white/5 ' +
                      (v.videoId === video?.videoId ? 'bg-blue-500/10' : '')
                    }
                  >
                    <div className="min-w-0">
                      <div className="text-sm line-clamp-2 text-white">{v.title}</div>
                      <span className={muted}>
                        {count(v.views)} views · {stamp(v.observedAt)} ET · {v.state}
                      </span>
                    </div>
                    <div className="tabular-nums font-medium text-sky-200">{change(v.change.views)}</div>
                  </button>
                ))}
              </div>
              <div className="flex justify-between gap-3">
                {offset > 0 && (
                  <button className={action} onClick={() => page(offset - 50)}>
                    Previous
                  </button>
                )}
                {data.nextOffset != null && (
                  <button className={action} onClick={() => page(data.nextOffset!)}>
                    Next 50
                  </button>
                )}
              </div>
            </>
          ) : (
            <Pending error={error} />
          )}
        </section>
      </div>
    </div>
  );
}

export function ShortPanel({ ask, index, video, select, refresh }: Props) {
  const [message, set] = useState('');
  const {
    value: r,
    error,
    refresh: reload,
  } = useRead<Comparison>(ask, video ? { action: 'compare', videoId: video.videoId } : null, 60);
  const t = r?.target,
    e = r?.studioEvidence,
    p = r?.processed;
  const [mark, choose] = useState('1h');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-between gap-3 items-center">
        <Picker
          videos={index.videos}
          id={video?.videoId ?? ''}
          select={(v) => {
            set('');
            select(v);
          }}
        />
        {r && (
          <a className={link} href={r.studioUrl} target="_blank" rel="noreferrer">
            View in Studio
          </a>
        )}
      </div>
      {!t || !r ? (
        <Pending error={error} />
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <div className={panel}>
              <h2 className="font-semibold">Release checks</h2>
              <p className="text-sm">
                {t.visibility} · {t.uploadStatus ?? 'processing unknown'} · {t.classification} · {t.seconds ?? '—'}
                s<br />
                {t.publishedAt ? 'Published ' + stamp(t.publishedAt) + ' ET' : 'No public release'} ·{' '}
                {t.ambiguous ? 'Uncertain release' : age(t.publicAgeSeconds)}
                <br />
                Metadata checked {stamp(t.checkedAt)} ET
              </p>
              <p className={muted}>
                {t.region ? 'Regional limits reported. Inspect Studio.' : 'No region limit reported.'} Other
                restrictions and claims require Studio.{' '}
                {t.prePublicViews != null ? 'Pre-public views ' + count(t.prePublicViews) : ''}
              </p>
              <h3 className="font-semibold text-sm">Feed exposure</h3>
              <p className="text-sm">
                {r.exposure === 'unknown'
                  ? 'Studio data needed. Exposure is unknown.'
                  : count(Number(e?.values.shownInFeed)) + ' appearances'}{' '}
                {e && ' · ' + e.window + ' · ' + stamp(e.capturedAt) + ' ET'}
              </p>
              {e && (
                <p className={muted}>
                  Stayed {e.values.stayed ?? '—'}% · Swiped {e.values.swiped ?? '—'}%
                </p>
              )}
              <p className={muted}>
                First check appearances. With enough exposure, compare stayed-to-watch against similar Shorts.
                Check the opening if it trails, then inspect seconds 4 and 7 and the payoff.
              </p>
            </div>
            <div className={panel}>
              <h2 className="font-semibold">YouTube Analytics · {p?.latestReturnedDate ?? 'Pending'} PT</h2>
              <div className="grid grid-cols-2 gap-3">
                {[
                  [p?.feedPlays, 'Feed plays'],
                  [p?.swipeReferrals, 'Swipe referrals'],
                  [p?.latestDay?.engagedViews, 'Engaged views'],
                  [p?.latestDay?.netSubscribers, 'Net subscribers'],
                ].map(([v, k]) => (
                  <div key={String(k)}>
                    <div className={muted}>{k}</div>
                    <div className="text-xl">{count(v)}</div>
                  </div>
                ))}
              </div>
              <p className={muted}>Playbacks and referrals can overlap. Missing rows stay unknown.</p>
              <h3 className="font-medium text-sm">Watch ratio by second</h3>
              <div className="flex gap-6">
                {[p?.retention.at4, p?.retention.at7, p?.retention.ending].map((pt, i) => (
                  <div key={i}>
                    <p className={muted}>{pt ? pt.second + 's' : ['4s', '7s', 'End'][i]}</p>
                    <p className="text-lg text-sky-200">{pct(pt?.watchRatio)}</p>
                  </div>
                ))}
              </div>
              <p className={muted}>
                {p?.retention.from
                  ? p.retention.from + ' to ' + p.retention.to + ' PT requested.'
                  : 'Awaiting retention data.'}{' '}
                Bins are approximate. Replays can exceed 100%.
              </p>
            </div>
          </div>
          <div className={panel}>
            <h2 className="font-semibold">At the same age</h2>
            <p className={muted}>
              {r.rule}{' '}
              {r.blocked === 'subject_not_matched'
                ? 'Set a subject below to match other Shorts.'
                : r.blocked
                  ? 'Comparison excluded · ' + r.blocked.replaceAll('_', ' ')
                  : ''}
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left tabular-nums whitespace-nowrap">
                <thead>
                  <tr>
                    {['Age', 'Views', 'Actual age', 'Prior median', 'Matched', 'Missed'].map((k) => (
                      <th className="pr-5 pb-2 font-normal text-surface-400" key={k}>
                        {k}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(t.checkpoints).map(([k, v]) => (
                    <tr key={k} className="border-t border-white/10">
                      {[
                        k,
                        v.views == null ? v.state.replaceAll('_', ' ') : count(v.views),
                        age(v.actualAgeSeconds),
                        count(r.benchmarks[k].median),
                        r.benchmarks[k].n,
                        r.benchmarks[k].missed,
                      ].map((val, j) => (
                        <td className="py-2 pr-5" key={j}>
                          {val}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {r.previous.length > 0 && (
              <>
                <select
                  aria-label="Individual comparison age"
                  value={mark}
                  onChange={(e) => choose(e.target.value)}
                >
                  {Object.keys(t.checkpoints).map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
                {r.previous.map((row) => (
                  <div key={row.videoId} className="text-sm">
                    {row.title} · {row.seconds}s · {stamp(row.publishedAt)} ET · {row.classification} ·{' '}
                    {count(row.checkpoints[mark].views)} at {age(row.checkpoints[mark].actualAgeSeconds)}
                  </div>
                ))}
              </>
            )}
          </div>
          <form
            key={t.videoId}
            className={panel}
            onSubmit={async (e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              set('Saving…');
              try {
                await ask({
                  action: 'tag',
                  videoId: t.videoId,
                  topic: f.get('topic'),
                  format: f.get('format'),
                  editSeconds: f.get('length') ? Number(f.get('length')) : null,
                  pinned: f.has('pinned'),
                });
                set('Saved in LotLister.');
                refresh();
                reload();
              } catch (err) {
                set((err as Error).message);
              }
            }}
          >
            <h2 className="font-semibold">Local comparison settings</h2>
            <div className="grid sm:grid-cols-3 gap-3 text-sm">
              {[
                ['Subject', 'topic', t.topic],
                ['Format', 'format', t.format],
                ['Edit length in seconds', 'length', video?.editSeconds],
              ].map(([k, n, v]) => (
                <label key={String(n)}>
                  {k}
                  <input
                    className="mt-1 w-full"
                    name={String(n)}
                    type={n === 'length' ? 'number' : 'text'}
                    step={n === 'length' ? '0.001' : undefined}
                    maxLength={60}
                    defaultValue={v ?? ''}
                  />
                </label>
              ))}
            </div>
            <label className="block text-sm">
              <input className="mr-2" type="checkbox" name="pinned" defaultChecked={t.pinned} />
              Track every minute after 72 hours
            </label>
            <button className={action}>Save settings</button>{' '}
            <span className={muted} role="status">
              {message}
            </span>
          </form>
        </>
      )}
    </div>
  );
}
