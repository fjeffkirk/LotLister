'use client';
import { useCallback, useEffect, useState } from 'react';
import type { compare } from '../../lib/youtube/comparison';
import type { liveRead } from '../../lib/youtube/live';
import type { studioRead } from '../../lib/youtube/studio';

export type Binding = { connectionId: string; expectedChannelId: string };
export type Video = {
  videoId: string;
  title: string;
  visibility: string;
  publishedAt: string | null;
  scheduledAt: string | null;
  kind: string;
  today: boolean;
  seconds: number | null;
  editSeconds: number | null;
  pinned: boolean;
  topic: string | null;
  format: string | null;
  hasStudio: boolean;
};
export type Index = {
  reports: boolean;
  monetary: boolean;
  videos: Video[];
  health: {
    state: string;
    enabled: boolean;
    bulk: boolean;
    bulkStatus?: { state: string; code?: string; types?: string[] };
    heartbeat: string | null;
    lastSuccessfulFetchAt: string | null;
    lastFullScan: string | null;
    publicVideos: number;
    reportError: string | null;
    collectorError: string | null;
    projectCollectorCalls: { category: string; calls: number }[];
    missingMinutesLast15: { videoId: string; minutes: number }[];
    recentReportFailures: { report: string }[];
    reportCoverage: { report: string; period: string; _count: number; _max: { observedAt: string } }[];
  };
};
type Serialized<T> = T extends Date
  ? string
  : T extends Array<infer V>
    ? Serialized<V>[]
    : T extends object
      ? { [Key in keyof T]: Serialized<T[Key]> }
      : T;
export type Live = Serialized<Exclude<Awaited<ReturnType<typeof liveRead>>, { state: 'disabled' }>>;
export type Comparison = Serialized<Awaited<ReturnType<typeof compare>>>;
export type Studio = Serialized<Awaited<ReturnType<typeof studioRead>>>;
export type Requester = <T>(args: Record<string, unknown>, signal?: AbortSignal) => Promise<T>;
export type Props = {
  ask: Requester;
  index: Index;
  video: Video | undefined;
  select: (id: string) => void;
  refresh: () => void;
  channel: Binding;
};
export const panel = 'panel p-4 sm:p-5 space-y-4 min-w-0';
export const muted = 'text-xs leading-5 text-surface-400';
export const action = 'btn btn-secondary btn-sm';
export const link = 'text-sm text-blue-300 hover:text-blue-200 underline underline-offset-4';
export function count(n: number | string | null | undefined) {
  if (n == null) return '—';
  return typeof n === 'string' && /^-?\d+$/.test(n)
    ? BigInt(n).toLocaleString('en-US')
    : Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 });
}
export const change = (n: string | null) => (n == null ? '—' : (Number(n) > 0 ? '+' : '') + count(n));
export const stamp = (s: string | null | undefined) =>
  s
    ? new Date(s).toLocaleString('en-US', {
        timeZone: 'America/New_York',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';
export const age = (s: number | null | undefined) =>
  s == null
    ? '—'
    : (s >= 3600 ? Math.floor(s / 3600) + 'h ' : '') +
      Math.floor((s % 3600) / 60) +
      'm ' +
      Math.floor(s % 60) +
      's';
export const pct = (v: number | string | null | undefined) =>
  v == null ? '—' : (Number(v) * 100).toFixed(1) + '%';
export function useClient(b: Binding) {
  const { connectionId, expectedChannelId } = b;
  return useCallback(
    async <T,>(args: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
      const res = await fetch('/api/youtube/observations', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...args, connectionId, expectedChannelId }),
        signal,
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error || 'Could not load this report.');
      return result.data;
    },
    [connectionId, expectedChannelId],
  );
}
export function useRead<T>(ask: Requester, args: Record<string, unknown> | null, seconds = 0) {
  const key = JSON.stringify(args);
  const [revision, setRevision] = useState(0);
  const [data, set] = useState<{ key: string; value?: T; error?: string }>();
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  useEffect(() => {
    if (key === 'null') return;
    let active = true;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const value = await ask<T>(JSON.parse(key), ctrl.signal);
        if (active) set({ key, value });
      } catch (error) {
        if (active) set({ key, error: error instanceof Error ? error.message : 'Report unavailable.' });
      }
      if (active && seconds) timer = setTimeout(read, seconds * 1000);
    }
    void read();
    return () => {
      active = false;
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [ask, key, revision, seconds]);
  return {
    value: data?.key === key ? data.value : undefined,
    error: data?.key === key ? data.error : undefined,
    refresh,
  };
}
export function Pending({ error }: { error?: string }) {
  return (
    <p role="status" className={error ? 'text-sm text-amber-200' : muted}>
      {error || 'Reading saved analytics…'}
    </p>
  );
}
export function Picker({
  videos,
  id,
  select,
  channel = false,
}: {
  videos: Video[];
  id: string;
  select: (id: string) => void;
  channel?: boolean;
}) {
  return (
    <select
      aria-label="Video"
      className="min-w-0 w-full max-w-xl text-sm"
      value={id}
      onChange={(e) => select(e.target.value)}
    >
      {channel && <option value="">Entire channel</option>}
      {['Today · Eastern', 'Earlier Shorts', 'Recaps and other videos', 'Nonpublic'].map((title, k) => {
        const items = videos.filter(
          (v) =>
            (v.visibility !== 'public' ? 3 : v.today ? 0 : ['short', 'provisional'].includes(v.kind) ? 1 : 2) ===
            k,
        );
        return items.length ? (
          <optgroup key={title} label={title}>
            {items.map((v) => (
              <option key={v.videoId} value={v.videoId}>
                {v.title}
                {v.kind === 'provisional' ? ' · provisional' : ''}
                {v.hasStudio ? ' · Studio' : ''}
              </option>
            ))}
          </optgroup>
        ) : null;
      })}
    </select>
  );
}
export function tabs<T extends string>(values: readonly T[], selected: T, choose: (v: T) => void, label: string) {
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={label}>
      {values.map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={v === selected}
          onClick={() => choose(v)}
          className={
            'text-sm rounded-lg border px-3 py-2 transition-colors ' +
            (v === selected
              ? 'bg-blue-400/15 border-blue-400/40 text-blue-100'
              : 'border-white/10 text-surface-300 hover:bg-white/5')
          }
        >
          {v}
        </button>
      ))}
    </div>
  );
}
