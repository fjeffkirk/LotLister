'use client';
import { useState } from 'react';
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
  useRead,
  type Props,
  type Studio,
} from './metrics';
import {
  fields,
  names,
  units,
  timeWindows,
  parseStudioValue,
  studioEntry,
  type StudioEntry,
} from '../../lib/youtube/studio-fields';

export function StudioPanel({ channel, ask, video, select, index, refresh }: Props) {
  const [method, setMethod] = useState<'Manual' | 'CSV'>('Manual');
  const [period, setPeriod] = useState<string>('lifetime');
  const [scope, setScope] = useState<'Video' | 'Channel'>('Video');
  const [csv, setCsv] = useState<string[][]>([]);
  const [columns, map] = useState<Record<string, string>>({});
  const [preview, show] = useState<StudioEntry[]>([]);
  const [offset, page] = useState(0);
  const [message, set] = useState('');
  const [working, busy] = useState(false);
  const [filter, choose] = useState<'Selected' | 'All imports'>('Selected');
  const selection = scope === 'Video' ? { videoId: video?.videoId } : { scope: 'channel' };
  const {
    value: history,
    error,
    refresh: reload,
  } = useRead<Studio>(ask, { action: 'studio', offset, ...(filter === 'Selected' ? selection : {}) });
  const linkTo =
    'https://studio.youtube.com/' +
    (scope === 'Video' && video
      ? 'video/' + video.videoId + '/analytics/tab-overview/period-default'
      : 'channel/' + channel.expectedChannelId + '/analytics');
  const relevant = fields.filter((f) =>
    period === 'last60m'
      ? f === 'realtime60m'
      : period === 'last48h'
        ? f === 'realtime48h'
        : f === 'first24'
          ? period === 'first24h' && scope === 'Video'
          : !f.startsWith('realtime'),
  );
  const keys = [...(scope === 'Video' ? ['videoId'] : []), 'channelId', ...relevant];
  const label = (k: string) =>
    k === 'videoId' ? 'Video ID' : k === 'channelId' ? 'Channel ID' : names[k as keyof typeof names];
  function clear() {
    show([]);
    set('');
  }
  async function readFile(file?: File) {
    clear();
    setCsv([]);
    map({});
    if (!file) return;
    try {
      if (file.size > 1024 * 1024) throw Error('Select a CSV under 1 MB.');
      const { parse } = await import('csv-parse/browser/esm/sync');
      const rows: string[][] = parse(await file.text(), {
        bom: true,
        skip_empty_lines: true,
        trim: true,
        max_record_size: 32000,
      });
      if (rows.length < 2 || rows.length > 501 || rows[0].length > 100)
        throw Error('Choose a CSV with headers and up to 500 data rows.');
      const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const matched: Record<string, string> = {};
      for (const field of [...fields, 'videoId', 'channelId']) {
        const i = rows[0].findIndex((x) =>
          [
            normalize(label(field)),
            normalize(field),
            ...(field === 'videoId' ? ['content'] : []),
            ...(field === 'stayed' ? ['stayedtowatchpercentage'] : []),
          ].includes(normalize(x)),
        );
        if (i !== -1) matched[field] = String(i);
      }
      setCsv(rows);
      map(matched);
    } catch (e) {
      set('CSV could not be loaded. ' + (e as Error).message.slice(0, 150));
    }
  }
  function prepare(form: HTMLFormElement) {
    clear();
    try {
      const data = new FormData(form);
      const window = period === 'dates' ? data.get('start') + '/' + String(data.get('end')) : period;
      const capturedAt = new Date(String(data.get('when'))).toISOString();
      const zone = String(data.get('zone'));
      if (method === 'CSV' && !csv.length) throw Error('Select an export.');
      if (method === 'CSV' && scope === 'Video' && !columns.videoId)
        throw Error('Map the Video ID column. Exclude summary and total rows.');
      if (method === 'CSV' && scope === 'Channel' && (csv.length !== 2 || columns.videoId))
        throw Error('Use one channel total without video IDs or choose Video.');
      const records = method === 'CSV' ? csv.slice(1) : [[]];
      const entries = records.map((row, i) => {
        const get = (k: string) => (columns[k] ? row[Number(columns[k])] : '');
        const videoId = scope === 'Channel' ? '' : method === 'CSV' ? get('videoId') : video?.videoId;
        if (method === 'CSV' && columns.channelId && get('channelId') !== channel.expectedChannelId)
          throw Error('Channel differs on row ' + (i + 2) + '.');
        if (scope === 'Video' && !index.videos.some((v) => v.videoId === videoId))
          throw Error('Unverified video on row ' + (i + 2) + '. Remove totals or check the selected channel.');
        const payload = Object.fromEntries(
          relevant.map((f) => [f, parseStudioValue(f, method === 'CSV' ? get(f) : String(data.get(f) ?? ''))]),
        );
        const result = studioEntry.safeParse({
          videoId,
          window,
          capturedAt,
          zone,
          payload,
          source: method.toLowerCase(),
        });
        if (!result.success) throw Error('Check entry ' + (i + 1) + '. ' + result.error.issues[0].message);
        return result.data;
      });
      show(entries);
    } catch (e) {
      set((e as Error).message);
    }
  }
  const display = (r: StudioEntry['payload']) =>
    fields
      .filter((k) => r[k] != null)
      .map(
        (k) =>
          names[k] + ' ' + (typeof r[k] === 'number' ? count(r[k]) : r[k]) + (units[k] === 'percent' ? '%' : ''),
      )
      .join(' · ');
  return (
    <div className="space-y-4">
      <section className={panel}>
        <div className="flex gap-2 flex-wrap justify-between items-center">
          <h2 className="font-semibold">Studio evidence</h2>
          <a className={link} href={linkTo} target="_blank" rel="noreferrer">
            Open YouTube Studio
          </a>
        </div>
        <div className="flex gap-3 flex-wrap">
          {tabs(
            ['Video', 'Channel'] as const,
            scope,
            (v) => {
              clear();
              setScope(v);
              page(0);
            },
            'Import scope',
          )}
          {scope === 'Video' && (
            <Picker
              videos={index.videos}
              id={video?.videoId ?? ''}
              select={(v) => {
                clear();
                select(v);
                page(0);
              }}
            />
          )}
        </div>
        <p className={muted}>
          In Studio, use Analytics → Advanced mode → Export current view. For Realtime, open Overview → Realtime →
          See more. Enter the capture time and each estimate separately. Leave unavailable fields blank. Imports
          are retained for up to 90 days.
        </p>
        {tabs(
          ['Manual', 'CSV'] as const,
          method,
          (v) => {
            clear();
            setMethod(v);
          },
          'Entry method',
        )}
        <form
          className="space-y-4 text-sm"
          onChange={clear}
          onSubmit={(e) => {
            e.preventDefault();
            prepare(e.currentTarget);
          }}
        >
          <div className="grid sm:grid-cols-3 gap-3">
            <label>
              Reporting window
              <select className="w-full mt-1" value={period} onChange={(e) => setPeriod(e.target.value)}>
                {[...timeWindows, 'dates'].map((w, i) => (
                  <option key={w} value={w}>
                    {['Lifetime', 'First 24 hours', 'Last 60 minutes', 'Last 48 hours', 'Specific dates'][i]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Captured in device time
              <input className="input block w-full mt-1" type="datetime-local" step="1" name="when" required />
            </label>
            <label>
              Report time zone
              <input
                className="block w-full mt-1"
                type="text"
                name="zone"
                defaultValue={Intl.DateTimeFormat().resolvedOptions().timeZone}
                required
              />
            </label>
            {period === 'dates' && (
              <>
                <label>
                  Start
                  <input className="block mt-1 w-full" name="start" type="date" required />
                </label>
                <label>
                  End
                  <input name="end" className="block mt-1 w-full" type="date" required />
                </label>
              </>
            )}
          </div>
          {method === 'CSV' ? (
            <>
              <label className="block">
                Studio export
                <input
                  className="block mt-2 max-w-full"
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(e) => void readFile(e.target.files?.[0])}
                />
              </label>
              {csv.length > 0 && (
                <>
                  <p className={muted}>
                    {csv.length - 1} rows · Map columns below. Percent values use 0 to 100. Exclude total rows from
                    a video export.
                  </p>
                  <div className="grid sm:grid-cols-3 gap-3">
                    {keys.map((k) => (
                      <label key={k}>
                        {label(k)}
                        <select
                          className="w-full mt-1"
                          value={columns[k] ?? ''}
                          onChange={(e) => map({ ...columns, [k]: e.target.value })}
                        >
                          <option value="">Ignore</option>
                          {csv[0].map((name, i) => (
                            <option value={i} key={i}>
                              {name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                </>
              )}
            </>
          ) : (
            <div key={period} className="grid sm:grid-cols-3 gap-3">
              {relevant.map((f) => (
                <label key={f}>
                  {names[f]}
                  {units[f] === 'percent' ? ' (%)' : ''}
                  <input
                    name={f}
                    type="text"
                    inputMode={units[f] === 'text' ? 'text' : 'decimal'}
                    className="block w-full mt-1"
                  />
                </label>
              ))}
            </div>
          )}
          <button className={action} type="submit">
            Preview entries
          </button>
        </form>
        {preview.length > 0 && (
          <div className="space-y-3">
            <h3>
              Preview · {preview.length} entries · {preview[0].window} · {stamp(preview[0].capturedAt)} ET
            </h3>
            <div className="max-h-72 overflow-auto">
              {preview.map((r, i) => (
                <p className="text-sm py-2 border-t border-white/10" key={i}>
                  {r.videoId || 'Channel'} · {display(r.payload)}
                </p>
              ))}
            </div>
            <button
              disabled={working}
              className="btn btn-primary btn-sm"
              onClick={async () => {
                busy(true);
                try {
                  const result = await ask<{ imported: number; skipped: number }>({
                    action: 'import',
                    entries: preview,
                  });
                  set(result.imported + ' imported · ' + result.skipped + ' existing snapshots skipped.');
                  show([]);
                  page(0);
                  choose('All imports');
                  reload();
                  refresh();
                } catch (err) {
                  set((err as Error).message);
                } finally {
                  busy(false);
                }
              }}
            >
              Save {preview.length} entries
            </button>
          </div>
        )}
        {message && (
          <p role="status" className="text-sm text-sky-200">
            {message}
          </p>
        )}
      </section>
      <section className={panel}>
        <div className="flex flex-wrap justify-between items-center gap-3">
          <h2>Imported readings</h2>
          {tabs(
            ['Selected', 'All imports'] as const,
            filter,
            (v) => {
              choose(v);
              page(0);
            },
            'Imported readings',
          )}
        </div>
        {!history ? (
          <Pending error={error} />
        ) : history.rows.length ? (
          history.rows.map((r, i) => (
            <div key={i} className="py-2 border-t border-white/10">
              <p className={muted}>
                {r.videoId || 'Channel'} · {r.window} · {stamp(r.capturedAt)} ET · {r.zone} · {r.method} ·{' '}
                {r.freshness}
              </p>
              <p className="text-sm">{display(r.values as StudioEntry['payload'])}</p>
            </div>
          ))
        ) : (
          <p className={muted}>Studio data needed. Missing values remain unknown.</p>
        )}
        {offset > 0 && (
          <button className={action} onClick={() => page(offset - 50)}>
            Previous
          </button>
        )}{' '}
        {history?.nextOffset != null && (
          <button className={action} onClick={() => page(history.nextOffset!)}>
            Next
          </button>
        )}
      </section>
    </div>
  );
}
