'use client';
import { useState, type ReactNode } from 'react';
import { LivePanel, ShortPanel } from './LivePanels';
import { StudioPanel } from './StudioPanel';
import {
  action,
  count,
  link,
  muted,
  panel,
  Pending,
  Picker,
  stamp,
  tabs,
  useClient,
  useRead,
  type Props,
  type Index,
  type Binding,
} from './metrics';
const reports = {
  daily: 'Daily results',
  playback_locations: 'Playback locations',
  traffic_sources: 'Traffic sources',
  content_types: 'Content types',
  device: 'Devices',
  country: 'Countries',
  subscribed: 'Subscription status',
  demographics: 'Age and gender',
  search_terms: 'Search terms',
  retention_detail: 'Retention by second',
  revenue: 'Estimated revenue',
  bulk_files: 'Daily CSV reports',
};
type Row = Record<string, string | number | null>;
type Result = {
  state: string;
  source: string;
  rows?: Row[];
  message?: string;
  observedAt?: string;
  stale?: boolean;
  startDate?: string;
  endDate?: string;
  latestReturnedDate?: string;
  coverage?: { missingDates: string[] | null };
  nextStartIndex?: number;
};
const label = (key: string) =>
  key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .replace(/^./, (c) => c.toUpperCase());
const sections = ['Live', 'Shorts', 'Audience', 'Studio data', 'Overview'] as const;
function Reports({ ask, index, video, select, channel }: Props) {
  const [key, choose] = useState<keyof typeof reports>('playback_locations');
  const [single, scope] = useState(false);
  const [days, range] = useState('90');
  const [startIndex, page] = useState(1);
  const retention = key === 'retention_detail',
    bulk = key === 'bulk_files',
    pay = key === 'revenue';
  const target = single || retention ? video?.videoId : '';
  const req =
    !(index.reports && (!pay || index.monetary)) || (retention && !target)
      ? null
      : {
          action: bulk ? 'bulk_files' : 'reports',
          ...(bulk ? {} : { report: key, startIndex, days: +days }),
          ...(target ? { videoId: target } : {}),
        };
  const { value: r, error, refresh } = useRead<Result>(ask, req);
  const rows = r?.rows ?? [];
  const dated = rows.some((row) => row.day != null);
  const sort = dated ? [...rows].sort((a, b) => String(b.day).localeCompare(String(a.day))) : rows;
  const columns = Object.keys(rows[0] ?? {}).sort((a, b) => Number(b === 'day') - Number(a === 'day'));
  const seconds = video?.seconds;
  const feed = sort.find((row) => row.insightPlaybackLocationType === 'SHORTS_FEED');
  const traffic = sort.find((row) => row.insightTrafficSourceType === 'SHORTS');
  return (
    <div className={panel}>
      <div className="flex flex-wrap gap-3 justify-between">
        <select
          className="max-w-full text-sm"
          aria-label="Report"
          value={key}
          onChange={(e) => {
            choose(e.target.value as keyof typeof reports);
            page(1);
          }}
        >
          {Object.entries(reports).map(([k, t]) => (
            <option key={k} value={k}>
              {t}
            </option>
          ))}
        </select>
        {!bulk &&
          tabs(
            ['7D', '28D', '90D'],
            days + 'D',
            (v) => {
              range(v.slice(0, -1));
              page(1);
            },
            'Completed Pacific days',
          )}
      </div>
      <Picker
        videos={index.videos}
        id={target ?? ''}
        select={(id) => {
          scope(!!id);
          if (id) select(id);
          page(1);
        }}
        channel={!retention}
      />
      {!index.reports ? (
        <p className={muted}>Reconnect and grant read-only Analytics access.</p>
      ) : pay && !index.monetary ? (
        <div className="space-y-3">
          <p className={muted}>
            Eligible YouTube Partner Program channels can opt in to read estimated USD revenue and monetized
            playbacks. Choose this same channel during Google consent.
          </p>
          <a className={link} href={'/api/youtube/connect?revenueFor=' + encodeURIComponent(channel.connectionId)}>
            Grant separate revenue access
          </a>
        </div>
      ) : !r ? (
        <Pending error={error} />
      ) : (
        <>
          <div className="flex flex-wrap justify-between gap-2">
            <div className={muted}>
              {bulk
                ? 'YouTube Reporting API · corrected daily files'
                : 'YouTube Analytics · ' + r.startDate + ' to ' + r.endDate + ' PT requested'}
              {!bulk && (
                <>
                  <br />
                  Latest date returned {r.latestReturnedDate ?? 'unknown'} ·{' '}
                  {r.stale ? 'stale' : r.state?.replaceAll('_', ' ')} · fetched {stamp(r.observedAt)} ET
                </>
              )}
            </div>
            <button className={action} onClick={refresh}>
              Reload
            </button>
          </div>
          {r.coverage?.missingDates?.length ? (
            <details className={muted}>
              <summary className="cursor-pointer">
                {r.coverage.missingDates.length} {r.coverage.missingDates.length === 1 ? 'date' : 'dates'} missing
                from this result
              </summary>
              {r.coverage.missingDates.join(', ')}
            </details>
          ) : null}
          {key === 'playback_locations' && (
            <p className="text-sm">
              {feed
                ? count(feed.views) + ' Shorts feed plays on ' + feed.day + '. '
                : 'No feed playback row returned. '}
              Shown in feed is a separate Studio measure.
            </p>
          )}
          {key === 'traffic_sources' && (
            <p className="text-sm">
              {traffic ? count(traffic.views) + ' swipe referrals on ' + traffic.day + '. ' : ''}Referrals can
              overlap with feed plays. A missing row leaves the count unknown.
            </p>
          )}
          {retention && (
            <p className={muted}>
              Approximate seconds use the edit length where available. A watch ratio of 1 means 100%. Replays can
              raise the ratio above 1.
            </p>
          )}
          {bulk && (
            <p className={muted}>
              Select a video for daily rows. Thumbnail impressions and click-through rates measure thumbnail
              exposure. Keep these separate from Shorts feed metrics.
            </p>
          )}
          {pay && <p className={muted}>Estimated USD · subject to correction</p>}
          {r.message && <p className={muted}>{r.message}</p>}
          {!rows.length ? (
            <p className={muted}>
              {r.state === 'pending'
                ? 'Waiting for the 90-day backfill.'
                : 'No rows available. Small audiences may be withheld.'}
            </p>
          ) : (
            <div className="overflow-auto max-h-[32rem]">
              <table className="text-sm min-w-full text-left tabular-nums whitespace-nowrap">
                <thead className="sticky top-0 bg-surface-900">
                  <tr>
                    {retention && <th className="p-2">Seconds</th>}
                    {columns.map((k) => (
                      <th className="p-2 font-medium text-surface-300" key={k}>
                        {label(k)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sort.map((row, i) => (
                    <tr
                      key={i}
                      className={
                        'border-t border-white/10 ' +
                        (row.insightPlaybackLocationType === 'SHORTS_FEED' ||
                        row.insightTrafficSourceType === 'SHORTS'
                          ? 'text-sky-200 bg-sky-500/5'
                          : '')
                      }
                    >
                      {retention && (
                        <td className="p-2">
                          {seconds && row.elapsedVideoTimeRatio != null
                            ? (seconds * Number(row.elapsedVideoTimeRatio)).toFixed(2)
                            : '—'}
                        </td>
                      )}
                      {columns.map((k) => (
                        <td className="p-2" key={k}>
                          {typeof row[k] === 'number' ? count(row[k]) : (row[k] ?? '—')}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {startIndex > 1 && (
            <button className={action} onClick={() => page(Math.max(1, startIndex - 200))}>
              Previous
            </button>
          )}{' '}
          {r.nextStartIndex && (
            <button className={action} onClick={() => page(r.nextStartIndex!)}>
              Next page
            </button>
          )}
        </>
      )}
    </div>
  );
}
export function AnalyticsWorkbench({ channel, children }: { channel: Binding; children: ReactNode }) {
  const ask = useClient(channel);
  const [tab, setTab] = useState<(typeof sections)[number]>('Live');
  const [videoId, select] = useState('');
  const [msg, set] = useState('');
  const { value: index, error, refresh } = useRead<Index>(ask, { action: 'index' }, 60);
  const h = index?.health;
  const video = index?.videos.find((v) => v.videoId === videoId) ?? index?.videos[0];
  async function settings(a: 'tracking' | 'bulk' | 'purge', enabled?: boolean) {
    if (
      a === 'purge' &&
      !window.confirm(
        'Erase all stored observations, imports and tags for this channel? YouTube videos, schedules and the connection stay intact.',
      )
    )
      return;
    if (
      a === 'bulk' &&
      enabled &&
      !window.confirm(
        'Enable the YouTube Reporting API in Google Cloud first. Allow LotLister to reuse or create daily reporting jobs for this channel?',
      )
    )
      return;
    set('Updating…');
    try {
      await ask({ action: a, ...(a === 'purge' ? { confirm: 'ERASE OBSERVATIONS' } : { enabled }) });
      set('Updated.');
      refresh();
    } catch (e) {
      set((e as Error).message);
    }
  }
  const props = index ? { ask, select, index, refresh, channel, video } : null;
  return (
    <div className="space-y-5 min-w-0">
      <div className="flex justify-between gap-3 flex-wrap items-center">
        {tabs(sections, tab, setTab, 'YouTube analytics')}
        {h && (
          <div className={'text-xs ' + (h.state === 'ready' ? 'text-emerald-300' : 'text-amber-200')}>
            <span aria-hidden="true" className="inline-block w-2 h-2 rounded-full bg-current mr-2" />
            {label(h.state)} · {stamp(h.lastSuccessfulFetchAt)} ET
          </div>
        )}
      </div>
      {tab === 'Overview' ? (
        children
      ) : !props || !h ? (
        <Pending error={error} />
      ) : !h.enabled ? (
        <div className={panel}>
          <p className={muted}>
            Background collection is off for this channel. Enabling it starts new counter history and a 90-day
            analytics backfill.
          </p>
          <button className={action} onClick={() => settings('tracking', true)}>
            Start collection
          </button>
        </div>
      ) : tab === 'Live' ? (
        <LivePanel {...props} />
      ) : tab === 'Shorts' ? (
        <ShortPanel {...props} />
      ) : tab === 'Audience' ? (
        <Reports {...props} />
      ) : (
        <StudioPanel {...props} />
      )}
      {msg && (
        <p role="status" className={muted}>
          {msg}
        </p>
      )}
      {h && (
        <details className={panel}>
          <summary className="text-sm cursor-pointer">
            Collection and data settings · {h.publicVideos ?? '—'} public videos
          </summary>
          <div className={muted}>
            Last worker check {stamp(h.heartbeat)} ET · Full scan {stamp(h.lastFullScan)} ET
            <br />
            Collector calls today PT across this project ·{' '}
            {h.projectCollectorCalls?.map((q) => label(q.category) + ' ' + count(q.calls)).join(' · ') ||
              'None yet'}
            <br />
            Minute gaps over the last 15 completed minutes · {h.missingMinutesLast15?.length ?? 0} eligible videos
            flagged
            <br />
            Bulk reporting · {h.bulk ? h.bulkStatus?.code || h.bulkStatus?.state || 'pending' : 'off'}
            {(h.reportError || h.collectorError || h.recentReportFailures?.length > 0) && (
              <p className="text-amber-300">
                {[h.collectorError, h.reportError, ...(h.recentReportFailures ?? []).map((f) => f.report)]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          </div>
          {h.reportCoverage?.map((g) => (
            <p className={muted} key={g.report + g.period}>
              {label(g.report)} · {g.period} · {g._count} reports · {stamp(g._max.observedAt)} ET
            </p>
          ))}
          <div className="flex gap-3 flex-wrap">
            {h.enabled && (
              <>
                <button className={action} onClick={() => settings('tracking', false)}>
                  Pause collection
                </button>
                <button className={action} onClick={() => settings('bulk', !h.bulk)}>
                  {h.bulk ? 'Stop CSV imports' : 'Enable daily CSV imports'}
                </button>
              </>
            )}
            <button className="btn btn-ghost btn-sm text-red-300" onClick={() => settings('purge')}>
              Erase stored analytics
            </button>
          </div>
          <p className={muted}>
            Pausing stops new collection. Existing Google reporting jobs remain in place. Counter history expires
            after 30 days. Disconnecting removes local analytics.
          </p>
        </details>
      )}
    </div>
  );
}
