import { groupedCounts } from './groups';
import { compare } from './comparison';
import { trackingHealth, type Binding } from './live';
import { studioRead } from './studio';

// Narrow, per-channel compatibility view for clients which cannot reload tools/list mid-session.
export async function dailyCompanion(account: string, b: Binding & { videoIds?: string[] }) {
  const key = { connectionId: b.connectionId, expectedChannelId: b.expectedChannelId };
  const h = await trackingHealth(account, key);
  if (!h.enabled) return;
  const videoId = b.videoIds?.[0];
  const note =
    'Separate current observations. These do not describe the requested daily date range or the native Studio Realtime report.';
  if (videoId) {
    const summary = await compare(account, { ...key, videoId });
    return {
      note,
      source: summary.source,
      observedAt: summary.observedAt,
      checkpoints: summary.target.checkpoints,
      benchmarks: summary.benchmarks,
      comparisonLimit: summary.blocked,
      exposure: summary.exposure,
      studioEvidence: summary.studioEvidence,
      processed: summary.processed,
    };
  }
  const [last15, last60, studio] = await Promise.all([
    groupedCounts(key, '15m'),
    groupedCounts(key, '60m'),
    studioRead(account, { ...key, scope: 'channel', offset: 0 }),
  ]);
  return {
    note,
    source: h.source,
    state: h.state,
    observedAt: h.observedAt,
    lastSuccessfulFetchAt: h.lastSuccessfulFetchAt,
    publicVideos: h.publicVideos,
    last15,
    last60,
    studioImports: studio.rows.slice(0, 2),
    collectorError: h.collectorError,
    reportError: h.reportError,
    collectorCalls: h.projectCollectorCalls,
    missingMinutesLast15: h.missingMinutesLast15,
  };
}
