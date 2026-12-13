import { z } from 'zod';

export const units = {
  shownInFeed: 'appearances',
  stayed: 'percent',
  swiped: 'percent',
  first24: 'views',
  realtime60m: 'estimated views',
  realtime48h: 'estimated views',
  restrictions: 'text',
  claims: 'text',
} as const;
export const names = {
  shownInFeed: 'Shown in feed',
  stayed: 'Stayed to watch',
  swiped: 'Swiped away',
  first24: 'First 24 hours',
  realtime60m: 'Realtime 60m',
  realtime48h: 'Realtime 48h',
  restrictions: 'Restrictions',
  claims: 'Claims',
} as const;
export type Field = keyof typeof names;
export const fields = Object.keys(names) as Field[];
export const timeWindows = ['lifetime', 'first24h', 'last60m', 'last48h'] as const;
export const validWindow = z.string().refine((value) => {
  if (timeWindows.some((w) => w === value)) return true;
  if (!/^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [a, b] = value.split('/');
  return (
    a <= b && [a, b].every((d) => Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d)
  );
}, 'Choose a precise reporting window.');
const count = z.number().int().min(0).safe().nullish();
const percent = z.number().finite().min(0).max(100).nullish();
const note = z.string().trim().min(1).max(250).nullish();
export const studioEntry = z
  .object({
    videoId: z.union([z.literal(''), z.string().regex(/^[\w-]{11}$/)]),
    capturedAt: z
      .string()
      .datetime({ offset: true })
      .refine(
        (v) => Date.parse(v) <= Date.now() + 60000 && Date.now() - Date.parse(v) < 90 * 86400000,
        'Use an actual capture in the past 90 days.',
      ),
    zone: z
      .string()
      .max(50)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }, 'Use an IANA time zone.'),
    window: validWindow,
    source: z.enum(['manual', 'csv']),
    payload: z
      .object({
        shownInFeed: count,
        stayed: percent,
        swiped: percent,
        first24: count,
        realtime60m: count,
        realtime48h: count,
        restrictions: note,
        claims: note,
      })
      .strict(),
  })
  .strict()
  .refine((r) => {
    const set = fields.filter((f) => r.payload[f] != null);
    if (!set.length) return false;
    if (r.window === 'last60m') return set.length === 1 && set[0] === 'realtime60m';
    if (r.window === 'last48h') return set.length === 1 && set[0] === 'realtime48h';
    if (r.payload.realtime60m != null || r.payload.realtime48h != null) return false;
    if (r.payload.first24 != null && (!r.videoId || r.window !== 'first24h')) return false;
    if (
      r.payload.stayed != null &&
      r.payload.swiped != null &&
      Math.abs(r.payload.stayed + r.payload.swiped - 100) > 1
    )
      return false;
    return true;
  }, 'Supply values matching the window. Enter each Realtime window separately and check percentages.');
export type StudioEntry = z.infer<typeof studioEntry>;
export function currentLabel(window: string, at: Date, now = Date.now()) {
  return now - at.getTime() <= ({ last60m: 5, last48h: 60 }[window] ?? 1440) * 60000 ? 'recent' : 'historical';
}
export const blank = Object.fromEntries(fields.map((k) => [k, null])) as Record<Field, null>;
export function parseStudioValue(field: Field, raw: string) {
  const v = raw.trim();
  if (!v || ['-', '–', '—', 'N/A'].includes(v)) return null;
  if (units[field] === 'text') return v;
  const value = units[field] === 'percent' ? v.replace(/%$/, '') : v;
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value))
    throw Error('Check ' + names[field] + ' units. Use a decimal point for percentages.');
  return Number(value.replace(/,/g, ''));
}
