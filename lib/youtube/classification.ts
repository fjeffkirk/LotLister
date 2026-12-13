import type { YoutubeTrackedVideo as Video } from '@prisma/client';
export const duration = (v: Video) => v.editSeconds ?? v.seconds;
export function classification(v: Video) {
  if (/best clips of the week|weekly (?:recap|compilation)/i.test(v.title) || v.format?.toLowerCase() === 'recap')
    return 'recap';
  if (v.contentType === 'SHORTS') return 'short';
  if (v.contentType && v.contentType !== 'UNSPECIFIED') return 'other';
  const seconds = duration(v);
  return seconds != null && seconds <= 180 ? 'provisional' : 'other';
}
export function publicDay(date: Date) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}
