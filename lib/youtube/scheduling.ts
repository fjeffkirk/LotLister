import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { getVideo, listChannelVideos, updateVideo } from './api';
import { assertSameChannel, buildPrivateCancellation, buildScheduleBody, resolvePublishInstant } from './policy';
import { type YoutubeVideo, YoutubeUserError } from './types';

const id = z.string().regex(/^[a-zA-Z0-9_-]{11}$/);
const time = z.string().datetime({ offset: true }).refine(v => Number.isFinite(Date.parse(v)));
const binding = {
  connectionId: z.string().trim().min(8).max(40),
  expectedChannelId: z.string().regex(/^UC[A-Za-z0-9_-]{22}$/),
  cancellationIntent: z.literal(true),
};
export const cancellationSchema = z.object({ ...binding, videoId: id, expectedPublishAt: time }).strict();
export const transferSchema = z.object({
  ...binding, originalVideoId: id, replacementVideoId: id, expectedPublishAt: time, publicationIntent: z.literal(true),
}).strict().refine(p => p.originalVideoId !== p.replacementVideoId);
export const reservationSchema = z.object({
  connectionId: binding.connectionId, expectedChannelId: binding.expectedChannelId,
  videoId: id, expectedPublishAt: time.nullable(), publishAt: time, publicationIntent: z.literal(true),
}).strict();
const swapSchema = z.object({
  ...binding, originalVideoId: id, replacementVideoId: id, publishAt: time, expiresAt: time,
}).strict().refine(p => p.originalVideoId !== p.replacementVideoId && Date.parse(p.expiresAt) < Date.parse(p.publishAt));
type Swap = z.infer<typeof swapSchema>;
type Connection = { id: string; channelId: string };

function conflict(message: string): never {
  throw new YoutubeUserError('schedule_conflict', message);
}

// An explicit, expiring owner plan is optional. Loading a plan never runs it.
// Only a separate authenticated scheduling request for the exact replacement
// AND instant can perform the two writes. Never select a source by title.
function plans(connection: Connection) {
  const raw = process.env.YOUTUBE_APPROVED_SLOT_SWAPS?.trim();
  if (!raw) return [];
  let parsed: Swap[];
  try { parsed = z.array(swapSchema).max(50).parse(JSON.parse(raw)); }
  catch { return conflict('The schedule replacement configuration is invalid. Check the approved plan.'); }
  return parsed.filter(p => p.connectionId === connection.id);
}

export function scheduleControls(connection: Connection) {
  return {
    privateCancellation: true,
    verifiedReservation: true,
    directReplacement: true,
    approvedReplacements: plans(connection).filter(p => p.expectedChannelId === connection.channelId && Date.parse(p.expiresAt) > Date.now()),
  };
}

export function approvedReplacement(connection: Connection, videoId: string, instant: Date) {
  const matches = plans(connection).filter(p => p.replacementVideoId === videoId);
  if (!matches.length) return;
  const [p] = matches;
  assertSameChannel(p.expectedChannelId, connection.channelId);
  if (matches.length !== 1 || Date.parse(p.publishAt) !== instant.getTime() || Date.parse(p.expiresAt) <= Date.now()) {
    conflict('The approved replacement is ambiguous, expired or for a different time. Check the schedule.');
  }
  return p;
}

function checkVideo(video: YoutubeVideo, videoId: string, channelId: string) {
  assertSameChannel(video.snippet?.channelId, channelId);
  if (video.id !== videoId || video.status?.privacyStatus !== 'private') {
    conflict('YouTube did not return the exact private video requested. Check its current visibility.');
  }
  return video;
}

function revision(v: YoutubeVideo) {
  if (!v.etag || v.etag === '*') conflict('YouTube did not supply a video revision. Reload the booking.');
  return v.etag.startsWith('"') ? v.etag : '"' + v.etag + '"';
}

async function readPrivate(token: string, videoId: string, channelId: string) {
  return checkVideo(await getVideo(token, videoId), videoId, channelId);
}

// YouTube can acknowledge a PUT while videos.list still returns the old
// booking. Poll only the prior state, never retry the PUT. A third state,
// changed visibility or a different channel immediately stops reconciliation.
export async function readBookingChange(token: string, videoId: string, channelId: string,
  previous: string | null, requested: string | null) {
  const instant = (value?: string | null) => value == null ? null : Date.parse(value);
  let video = await readPrivate(token, videoId, channelId);
  for (const ms of [350, 900, 1800]) {
    const actual = instant(video.status?.publishAt);
    if (actual === instant(requested) || actual !== instant(previous)) break;
    await delay(ms);
    video = await readPrivate(token, videoId, channelId);
  }
  return video;
}

export async function clearPrivateBooking(token: string, connection: Connection, video: YoutubeVideo,
  input: z.infer<typeof cancellationSchema>) {
  const p = cancellationSchema.parse(input);
  assertSameChannel(p.expectedChannelId, connection.channelId);
  if (p.connectionId !== connection.id) conflict('The selected YouTube connection changed.');
  checkVideo(video, p.videoId, connection.channelId);
  const update = buildPrivateCancellation(video, p.expectedPublishAt);
  if (update) await updateVideo(token, update.part, update.body, revision(video));
  const fresh = update ? await readBookingChange(token, p.videoId, connection.channelId, p.expectedPublishAt, null) : video;
  if (fresh.status?.publishAt != null) {
    throw new YoutubeUserError('cancellation_unconfirmed', 'YouTube still reports a scheduled time. Do not schedule a second copy.');
  }
  return { changed: Boolean(update), video: fresh };
}

function checkReady(v: YoutubeVideo) {
  if (v.status?.uploadStatus !== 'processed' || v.processingDetails?.processingStatus !== 'succeeded'
      || v.status.failureReason || v.status.rejectionReason || v.contentDetails?.regionRestriction) {
    conflict('Both videos must be processed and unrestricted before a replacement.');
  }
  revision(v);
}

async function verifySlot(token: string, p: Swap, expectedId?: string, secondRead = false): Promise<void> {
  const videos = await listChannelVideos(token, p.expectedChannelId);
  const occupants = videos.filter(v => v.status?.publishAt && Date.parse(v.status.publishAt) === Date.parse(p.publishAt));
  if (!secondRead && ((!expectedId && occupants.length === 1 && occupants[0].id === p.originalVideoId)
    || (expectedId && occupants.length === 0))) {
    await delay(700);
    return verifySlot(token, p, expectedId, true);
  }
  if (![p.originalVideoId, p.replacementVideoId].every(id => videos.some(v => v.id === id && v.status?.privacyStatus === 'private'))
    || (expectedId ? occupants.length !== 1 || occupants[0].id !== expectedId : occupants.length !== 0)) {
    conflict('Channel inventory does not match the approved slot. Inspect both videos before retrying.');
  }
}

async function book(token: string, v: YoutubeVideo, p: { publishAt: string }) {
  const at = resolvePublishInstant(p.publishAt, undefined, new Date());
  const update = buildScheduleBody(v, at.toISOString());
  await updateVideo(token, update.part, update.body, revision(v));
}

// A statistics update or thumbnail URL rotation can change the resource tag.
// Compare persisted fields and still require the latest ETag on the PUT.
function sameEdition(a: YoutubeVideo, b: YoutubeVideo) {
  const state = (v: YoutubeVideo) => {
    const s = v.snippet;
    return [v.id, s?.channelId, s?.title, s?.description, s?.tags, s?.categoryId,
      s?.defaultLanguage, s?.defaultAudioLanguage, v.status, v.contentDetails, v.processingDetails?.processingStatus];
  };
  return isDeepStrictEqual(state(a), state(b));
}

export async function reserveSlot(token: string, connection: Connection, input: z.infer<typeof reservationSchema>) {
  const p = reservationSchema.parse(input);
  assertSameChannel(p.expectedChannelId, connection.channelId);
  if (connection.id !== p.connectionId) conflict('Wrong connection for this booking.');
  const instant = resolvePublishInstant(p.publishAt, undefined, new Date());
  const videos = await listChannelVideos(token, p.expectedChannelId);
  if (!videos.some(v => v.id === p.videoId && v.status?.privacyStatus === 'private') ||
      videos.some(v => v.id !== p.videoId && v.status?.publishAt && Date.parse(v.status.publishAt) === instant.getTime())) {
    conflict('The video is missing or another video occupies the requested time.');
  }
  const current = await readPrivate(token, p.videoId, p.expectedChannelId);
  checkReady(current);
  const previous = current.status?.publishAt ?? null;
  if (previous && Date.parse(previous) === instant.getTime()) return { changed: false, video: current };
  if (previous == null ? p.expectedPublishAt !== null :
      !p.expectedPublishAt || Date.parse(previous) <= Date.now() || Date.parse(previous) !== Date.parse(p.expectedPublishAt)) {
    conflict('The previous booking differs from the expected time. Refresh the video.');
  }
  await book(token, current, p);
  const fresh = await readBookingChange(token, p.videoId, p.expectedChannelId, previous, p.publishAt);
  if (!fresh.status?.publishAt || Date.parse(fresh.status.publishAt) !== instant.getTime()) {
    conflict('YouTube did not confirm the booking. Check the inventory before retrying.');
  }
  return { changed: true, video: fresh };
}

async function pair(token: string, p: Swap) {
  return Promise.all([readPrivate(token, p.originalVideoId, p.expectedChannelId),
    readPrivate(token, p.replacementVideoId, p.expectedChannelId)]);
}

function confirmed(p: Swap, old: YoutubeVideo, next: YoutubeVideo) {
  return old.status?.publishAt == null && next.status?.publishAt != null
    && Date.parse(next.status.publishAt) === Date.parse(p.publishAt);
}

// The two YouTube writes are not atomic. A failed or ambiguous response
// must never result in two scheduled copies or an immediate publication.
export async function replaceBooking(token: string, connection: Connection, p: Swap) {
  assertSameChannel(p.expectedChannelId, connection.channelId);
  if (connection.id !== p.connectionId || !p.cancellationIntent) conflict('The plan does not match this connection.');
  const [old, next] = await pair(token, p);
  checkReady(old);
  checkReady(next);
  if (confirmed(p, old, next)) {
    await verifySlot(token, p, p.replacementVideoId);
    return { original: old, replacement: next, changed: false };
  }
  if (next.status?.publishAt != null || !old.status?.publishAt || Date.parse(old.status.publishAt) !== Date.parse(p.publishAt)) {
    conflict('The original or replacement schedule changed. Refresh both videos.');
  }
  await verifySlot(token, p, p.originalVideoId);
  if (Date.parse(p.publishAt) - Date.now() <= 300_000 || Date.parse(p.expiresAt) <= Date.now()) {
    conflict('This plan expired or the slot is less than five minutes away.');
  }
  const cleared = await clearPrivateBooking(token, connection, old, {
    connectionId: p.connectionId, expectedChannelId: p.expectedChannelId, cancellationIntent: true,
    videoId: p.originalVideoId, expectedPublishAt: p.publishAt,
  });
  await verifySlot(token, p);
  const [kept, ready] = await pair(token, p);
  if (kept.status?.publishAt != null || ready.status?.publishAt != null || !sameEdition(ready, next)) {
    conflict('A video changed after cancellation. Inspect both private videos before scheduling.');
  }
  checkReady(ready);
  try {
    await book(token, ready, p);
  } catch (error) {
    const rejected = error instanceof YoutubeUserError &&
      ['invalidPublishAt', 'invalidVideoMetadata', 'forbidden', 'invalidRequest'].includes(error.code);
    const b = rejected ? await readPrivate(token, p.replacementVideoId, p.expectedChannelId)
      : await readBookingChange(token, p.replacementVideoId, p.expectedChannelId, null, p.publishAt);
    const a = await readPrivate(token, p.originalVideoId, p.expectedChannelId);
    if (confirmed(p, a, b)) {
      await verifySlot(token, p, p.replacementVideoId);
      return { original: a, replacement: b, changed: true };
    }
    // Restore only on a definitive rejection, never after a timeout or a
    // concurrent change. The empty slot and both revisions must still match.
    if (rejected
        && !a.status?.publishAt && !b.status?.publishAt && sameEdition(a, cleared.video) && sameEdition(b, ready)) {
      await verifySlot(token, p);
      await book(token, a, p);
      await verifySlot(token, p, p.originalVideoId);
      throw new YoutubeUserError('original_restored', 'YouTube rejected the replacement. The original booking was restored and verified.');
    }
    throw error;
  }
  const replacement = await readBookingChange(token, p.replacementVideoId, p.expectedChannelId, null, p.publishAt);
  const original = await readPrivate(token, p.originalVideoId, p.expectedChannelId);
  if (!confirmed(p, original, replacement)) conflict('YouTube did not confirm the transfer. Inspect both videos before retrying.');
  await verifySlot(token, p, p.replacementVideoId);
  return { original, replacement, changed: true };
}
