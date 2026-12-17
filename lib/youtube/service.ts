import { videoSnapshot } from './live';
import { randomBytes } from 'crypto';
import { appendMediaChunk, finalizeMediaChunks, MAX_UPLOAD_CHUNK_BYTES, readChunkProgress, withMediaUploadLock } from './chunked-media';
import { byteCount } from './byte-count';
import { Readable } from 'stream';
import { getPublicBaseUrl } from '../ebay';
import prisma from '../prisma';
import { getVideo, setThumbnail, updateVideo } from './api';
import { approvedReplacement, cancellationSchema, clearPrivateBooking, readBookingChange, replaceBooking, reservationSchema, reserveSlot, transferSchema } from './scheduling';
import { MAX_THUMBNAIL_BYTES, maxUploadBytes, youtubeCallbackUrl, youtubeConfigured } from './config';
import { connectionStatus, disconnectConnection, getValidAccessToken, listConnections, markConnectionReconnect, requireOwnedConnection, saveGoogleConnection, settingsView } from './connections';
import { enqueueVideoUpload, scheduleYoutubeWork, storagePathFor, uploadStatus } from './jobs';
import {
  newAssetExpiry,
  checkUploadSpace,
  openUploadGrant,
  relativeMediaPath,
  resolveMediaPath,
  signUploadGrant,
  uploadUrlFor,
  writeUploadStream,
} from './media';
import { exchangeAuthCode, type GoogleTokenResponse } from './oauth';
import {
  assertSameChannel,
  buildMetadataUpdate,
  buildPublishBody,
  buildMakePrivateBody,
  buildScheduleBody,
  interpretVideo,
  redactSecrets,
  regionNotes,
  requirePublicationIntent,
  resolvePublishInstant,
  studioUrl,
  visibilityReport,
  watchUrl,
  type MetadataPatch,
} from './policy';
import { screenUrl } from './ssrf';
import { type Visibility, type YoutubeVideo, YoutubeUserError } from './types';

export const DIRECT_UPLOAD_INSTRUCTIONS = [
  'Call youtube_media_upload_prepare with the file name, exact byte size, and content type. It returns mediaAssetId and an expiring uploadUrl.',
  'From the program that has the MP4 bytes, PUT the raw file to uploadUrl with Content-Type: application/octet-stream. Do not send base64. A ChatGPT sandbox path or sandbox URL is not on this server and will be rejected.',
  'For large files, use sequential PUT requests of at most 64 MiB with Content-Range: bytes START-END/TOTAL and X-Upload-SHA256: the lowercase whole-file SHA-256. Each reply gives committed offset; GET the same signed URL to resume. After all bytes, POST that URL with X-Upload-SHA256 to verify the complete checksum and finalize. Grants and overall size limits still apply.',
  'Only a response with status ready confirms that the media can be queued for YouTube.',
  'Call youtube_connections_list, copy the connectionId whose channelId matches the YouTube channel you intend to use, then call youtube_upload_video with that connectionId, the mediaAssetId, and a new idempotency key. Visibility defaults to private.',
  'Poll youtube_upload_status with the job id until status is processed, rejected, failed, or uncertain. Statuses uploaded and processing mean YouTube has not finished. Do not treat the video as public unless actualVisibility is public.',
].join(' ');

export const SOURCE_UPLOAD_INSTRUCTIONS = 'Pass sourceUrl only when the MP4 is already on a public https URL that this server can download. Private, link-local, metadata, and sandbox addresses are rejected. Then call youtube_upload_video with the returned mediaAssetId. The worker downloads the file into durable storage before the YouTube upload.';

export async function connectSettings(accountId: string, origin: string) {
  const view = await settingsView(accountId, origin);
  return { ...view, maxUploadBytes: maxUploadBytes(), callbackUrl: youtubeCallbackUrl(origin) };
}

export async function finishOAuth(accountId: string, token: GoogleTokenResponse, expectedChannelId?:string) {
  return saveGoogleConnection(accountId, token, expectedChannelId);
}

export async function exchangeYoutubeCode(input: { code: string; redirectUri: string; codeVerifier: string }) {
  return exchangeAuthCode(input);
}

export { listConnections, connectionStatus, disconnectConnection, uploadStatus };

export async function prepareMedia(accountId: string, origin: string, input: {
  filename?: string;
  byteSize?: number;
  contentType?: string;
  sourceUrl?: string;
}) {
  if (!youtubeConfigured()) {
    throw new YoutubeUserError('not_configured', 'Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, and YOUTUBE_TOKEN_ENCRYPTION_KEY on the server.');
  }
  const id = `ma_${randomBytes(12).toString('hex')}`;
  const storagePath = relativeMediaPath(accountId, id);
  const imageHint = (input.contentType ?? '').startsWith('image/');
  if (input.sourceUrl) {
    await screenUrl(input.sourceUrl);
    await prisma.youtubeMediaAsset.create({
      data: {
        id,
        userEmail: accountId,
        kind: imageHint ? 'image' : 'video',
        status: 'remote',
        filename: sanitizeFilename(input.filename || (imageHint ? 'image' : 'video.mp4')),
        contentType: input.contentType || (imageHint ? 'image/jpeg' : 'video/mp4'),
        storagePath,
        sourceUrl: input.sourceUrl,
      },
    });
    scheduleYoutubeWork();
    return {
      mediaAssetId: id,
      status: 'remote',
      transfer: { method: 'source_url' as const, instructions: SOURCE_UPLOAD_INSTRUCTIONS },
    };
  }
  if (!input.filename || !Number.isSafeInteger(input.byteSize) || !input.byteSize || input.byteSize <= 0 || !input.contentType) {
    throw new YoutubeUserError('invalid_media', 'Provide filename, byteSize, and contentType, or provide a public https sourceUrl.');
  }
  const limit = imageHint ? MAX_THUMBNAIL_BYTES : maxUploadBytes();
  if (input.byteSize > limit) {
    throw new YoutubeUserError('too_large', `The file exceeds the configured ${limit} byte upload limit for this server.`);
  }
  await checkUploadSpace(input.byteSize);
  const expiresAt = newAssetExpiry();
  await prisma.youtubeMediaAsset.create({
    data: {
      id,
      userEmail: accountId,
      kind: imageHint ? 'image' : 'video',
      status: 'pending',
      filename: sanitizeFilename(input.filename),
      contentType: input.contentType,
      byteSize: BigInt(input.byteSize),
      storagePath,
      expiresAt,
    },
  });
  const grant = signUploadGrant({
    assetId: id,
    accountId,
    exp: Math.floor(expiresAt.getTime() / 1000),
    maxBytes: input.byteSize,
  });
  return {
    mediaAssetId: id,
    status: 'pending',
    expiresAt: expiresAt.toISOString(),
    transfer: {
      method: 'PUT' as const,
      uploadUrl: uploadUrlFor(getPublicBaseUrl(origin), id, grant),
      headers: { 'Content-Type': 'application/octet-stream' },
      instructions: DIRECT_UPLOAD_INSTRUCTIONS,
    },
  };
}

export async function acceptMediaBytes(assetId: string, token: string, stream: Readable) {
  try { return await withMediaUploadLock(assetId, () => acceptWholeMediaBytes(assetId, token, stream)); }
  catch (error) { stream.destroy(); throw error; }
}

async function acceptWholeMediaBytes(assetId: string, token: string, stream: Readable) {
  const grant = openUploadGrant(token, Math.floor(Date.now() / 1000));
  if (grant.assetId !== assetId) {
    throw new YoutubeUserError('upload_unauthorized', 'The upload URL does not match this media asset.');
  }
  const asset = await prisma.youtubeMediaAsset.findFirst({ where: { id: assetId, userEmail: grant.accountId } });
  if (!asset) throw new YoutubeUserError('upload_unauthorized', 'The upload URL does not match a media asset for this account.');
  if (asset.status === 'ready') {
    throw new YoutubeUserError('already_uploaded', 'This upload URL was already used. Prepare a new upload if the file must be sent again.');
  }
  const destination = resolveMediaPath(asset.storagePath || storagePathFor(grant.accountId, assetId));
  if (await readChunkProgress(destination)) {
    throw new YoutubeUserError('upload_conflict', 'A resumable transfer exists. Continue its chunks instead of replacing it.');
  }
  try {
    const written = await writeUploadStream(stream, destination, Math.min(grant.maxBytes, asset.kind === 'image' ? MAX_THUMBNAIL_BYTES : maxUploadBytes()));
    if (written.sniffed.kind !== asset.kind) {
      await prisma.youtubeMediaAsset.update({ where: { id: asset.id }, data: { status: 'failed', errorMessage: 'The file type did not match this upload.' } });
      throw new YoutubeUserError('invalid_media', asset.kind === 'video'
        ? 'The uploaded file is not an MP4, MOV, or WebM video.'
        : 'The uploaded file is not a JPEG, PNG, or GIF thumbnail.');
    }
    if (written.sniffed.kind === 'image' && written.byteSize > MAX_THUMBNAIL_BYTES) {
      throw new YoutubeUserError('too_large', 'Thumbnails must be 2 MB or smaller.');
    }
    await prisma.youtubeMediaAsset.update({
      where: { id: asset.id },
      data: { status: 'ready', byteSize: BigInt(written.byteSize), contentType: written.sniffed.contentType, errorMessage: null },
    });
    return { mediaAssetId: asset.id, status: 'ready' as const, byteSize: written.byteSize, contentType: written.sniffed.contentType, kind: written.sniffed.kind };
  } catch (error) {
    if (error instanceof YoutubeUserError && error.code !== 'already_uploaded') {
      await prisma.youtubeMediaAsset.update({
        where: { id: asset.id },
        data: { status: asset.status === 'ready' ? 'ready' : 'failed', errorMessage: error.message.slice(0, 400) },
      }).catch(() => undefined);
    }
    throw error;
  }
}

async function ownedTransfer(assetId: string, token: string) {
  const grant = openUploadGrant(token, Math.floor(Date.now() / 1000));
  if (grant.assetId !== assetId) throw new YoutubeUserError('upload_unauthorized', 'The signed URL does not match this asset.');
  const asset = await prisma.youtubeMediaAsset.findFirst({ where: { id: assetId, userEmail: grant.accountId } });
  if (!asset || !['pending', 'ready'].includes(asset.status) || asset.byteSize === null || byteCount(asset.byteSize) !== grant.maxBytes) {
    throw new YoutubeUserError('upload_unauthorized', 'No matching prepared asset exists for this account and grant.');
  }
  const destination = resolveMediaPath(asset.storagePath || storagePathFor(grant.accountId, assetId));
  const limit = asset.kind === 'image' ? MAX_THUMBNAIL_BYTES : maxUploadBytes();
  if (grant.maxBytes > limit) throw new YoutubeUserError('too_large', 'The prepared file exceeds the current upload limit.');
  return { asset, destination, limit, total: grant.maxBytes };
}

export async function mediaTransferStatus(assetId: string, token: string) {
  return withMediaUploadLock(assetId, async () => {
    const { asset, destination, total } = await ownedTransfer(assetId, token);
    const progress = await readChunkProgress(destination);
    return { mediaAssetId: asset.id, status: asset.status, byteSize: total,
      offset: asset.status === 'ready' ? total : progress?.offset ?? 0,
      sha256: progress?.sha256 ?? null, maxChunkBytes: MAX_UPLOAD_CHUNK_BYTES };
  });
}

export async function acceptMediaChunk(assetId: string, token: string, stream: Readable, contentRange: string, sha256: string) {
  try {
    return await withMediaUploadLock(assetId, async () => {
      const { asset, destination, limit, total } = await ownedTransfer(assetId, token);
      if (asset.status === 'ready') throw new YoutubeUserError('already_uploaded', 'This asset is already ready.');
      const progress = await appendMediaChunk(stream, destination, { contentRange, total, limit, sha256 });
      return { mediaAssetId: asset.id, status: 'pending', ...progress, maxChunkBytes: MAX_UPLOAD_CHUNK_BYTES };
    });
  } catch (error) { stream.destroy(); throw error; }
}

export async function finishMediaTransfer(assetId: string, token: string, sha256: string) {
  return withMediaUploadLock(assetId, async () => {
    const { asset, destination, limit, total } = await ownedTransfer(assetId, token);
    const written = await finalizeMediaChunks(destination, { total, limit, sha256, kind: asset.kind });
    await prisma.youtubeMediaAsset.update({ where: { id: asset.id }, data: {
      status: 'ready', byteSize: BigInt(written.byteSize), contentType: written.sniffed.contentType, errorMessage: null,
    } });
    return { mediaAssetId: asset.id, status: 'ready', byteSize: written.byteSize,
      sha256: written.sha256, contentType: written.sniffed.contentType, kind: written.sniffed.kind };
  });
}

export async function startVideoUpload(input: Parameters<typeof enqueueVideoUpload>[0]) {
  return enqueueVideoUpload(input);
}

async function callYoutube<T>(connectionId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof YoutubeUserError && error.code === 'reconnect_required') {
      await markConnectionReconnect(connectionId, error.message).catch(() => undefined);
    }
    throw error;
  }
}

async function ownedVideo(accountId: string, connectionId: string, videoId: string) {
  const connection = await requireOwnedConnection(accountId, connectionId);
  if (connection.status !== 'connected') {
    throw new YoutubeUserError('reconnect_required', connection.statusDetail || 'Reconnect this YouTube channel in LotLister settings.');
  }
  const token = await getValidAccessToken(accountId, connectionId);
  const video = await getVideo(token, videoId);
  assertSameChannel(video.snippet?.channelId, connection.channelId);
  return { connection, token, video };
}

export async function readVideo(accountId: string, connectionId: string, videoId: string) {
  return callYoutube(connectionId, async () => {
    const { connection, video } = await ownedVideo(accountId, connectionId, videoId);
    const current = publicVideo(connection, video);
    const observations = current.privacyStatus === 'public'
      ? await videoSnapshot(connection.id, videoId, connection.scopes.split(/\s+/).includes('https://www.googleapis.com/auth/yt-analytics.readonly')).catch(() => null) : null;
    return { ...current, retrievedAt: new Date().toISOString(), observations };
  });
}

export async function updateMetadata(accountId: string, connectionId: string, videoId: string, patch: MetadataPatch) {
  return callYoutube(connectionId, async () => {
  const { connection, token, video } = await ownedVideo(accountId, connectionId, videoId);
  const update = buildMetadataUpdate(video, patch);
  await updateVideo(token, update.part, update.body);
  const fresh = await getVideo(token, videoId);
  assertSameChannel(fresh.snippet?.channelId, connection.channelId);
  return { updated: true, video: publicVideo(connection, fresh), preserved: 'Fields that were not included in the request were sent back unchanged.' };
  });
}

export async function publishVideo(accountId: string, connectionId: string, videoId: string, visibility: 'public' | 'unlisted', publicationIntent: unknown) {
  return callYoutube(connectionId, async () => {
  requirePublicationIntent(publicationIntent, `Publishing this video as ${visibility}`);
  const { connection, token, video } = await ownedVideo(accountId, connectionId, videoId);
  const update = buildPublishBody(video, visibility);
  await updateVideo(token, update.part, update.body);
  const fresh = await getVideo(token, videoId);
  const report = visibilityReport(visibility, fresh.status?.privacyStatus);
  return {
    published: report.matchesRequest,
    requestedVisibility: visibility,
    publicationIntent: true,
    connectionId: connection.id,
    channelId: connection.channelId,
    channelTitle: connection.channelTitle,
    ...report,
    video: publicVideo(connection, fresh),
  };
  });
}

/** Explicitly selected existing uploads only. Never publishes, cancels, or deletes. */
export async function makeVideosPrivate(accountId: string, input: {
  connectionId: string;
  expectedChannelId: string;
  videoIds: string[];
}) {
  return callYoutube(input.connectionId, async () => {
    const connection = await requireOwnedConnection(accountId, input.connectionId);
    assertSameChannel(input.expectedChannelId, connection.channelId);
    if (connection.status !== 'connected') {
      throw new YoutubeUserError('reconnect_required', connection.statusDetail || 'Reconnect this YouTube channel in LotLister settings.');
    }
    const token = await getValidAccessToken(accountId, connection.id);
    const results = [];
    // Preflight the whole batch before the first write. For later batches
    // callers must supply the exact IDs again, not a moving inventory filter.
    const checked = [];
    for (const id of input.videoIds) {
      const video = await getVideo(token, id);
      assertSameChannel(video.snippet?.channelId, connection.channelId);
      if (video.id !== id) throw new YoutubeUserError('not_found', 'YouTube did not return the exact requested upload.');
      const update = buildMakePrivateBody(video);
      if (update && (!video.etag || video.etag === '*')) {
        throw new YoutubeUserError('visibility_conflict', 'YouTube did not return a usable revision for the upload.');
      }
      checked.push({ id, video, update });
    }
    for (const { id, video, update } of checked) {
      if (!update) {
        results.push({ videoId: id, status: 'already_private' });
        continue;
      }
      const etag = video.etag!;
      try {
        await updateVideo(token, update.part, update.body, etag.startsWith('"') ? etag : '"' + etag + '"');
        const fresh = await getVideo(token, id);
        assertSameChannel(fresh.snippet?.channelId, connection.channelId);
        if (fresh.id !== id || fresh.status?.privacyStatus !== 'private' || fresh.status.publishAt != null) {
          throw new YoutubeUserError('visibility_unconfirmed', 'YouTube has not confirmed that this upload is private and unscheduled.');
        }
        results.push({ videoId: id, status: 'made_private' });
      } catch (error) {
        // Do not retry an uncertain write or proceed with the rest of the batch.
        if (error instanceof YoutubeUserError && error.code === 'reconnect_required') throw error;
        results.push({ videoId: id, status: 'unconfirmed', message: 'Check the upload inventory before retrying.' });
        break;
      }
    }
    return { connectionId: connection.id, channelId: connection.channelId, results,
      notAttempted: input.videoIds.slice(results.length), complete: results.length === checked.length &&
        results.every(result => result.status !== 'unconfirmed') };
  });
}

export async function cancelVideoSchedule(accountId: string, args: unknown) {
  const input = cancellationSchema.parse(args);
  return callYoutube(input.connectionId, async () => {
    const { connection, token, video } = await ownedVideo(accountId, input.connectionId, input.videoId);
    const cleared = await clearPrivateBooking(token, connection, video, input);
    return {
      connectionId: connection.id, channelId: connection.channelId, cancelled: true, changed: cleared.changed,
      previousPublishAt: video.status?.publishAt ?? null, actualPublishAt: null,
      video: publicVideo(connection, cleared.video),
    };
  });
}

export async function reserveVideoSlot(accountId: string, input: unknown) {
  const p = reservationSchema.parse(input);
  return callYoutube(p.connectionId, async () => {
    const { connection, token } = await ownedVideo(accountId, p.connectionId, p.videoId);
    const result = await reserveSlot(token, connection, p);
    return { scheduled: true, changed: result.changed, video: publicVideo(connection, result.video) };
  });
}

export async function replaceVideoSchedule(accountId: string, input: unknown) {
  const { expectedPublishAt, ...p } = transferSchema.parse(input);
  return callYoutube(p.connectionId, async () => {
    const { connection, token } = await ownedVideo(accountId, p.connectionId, p.replacementVideoId);
    const at = resolvePublishInstant(expectedPublishAt, undefined, new Date());
    const result = await replaceBooking(token, connection, {
      ...p, publishAt: at.toISOString(), expiresAt: new Date(at.getTime() - 300_000).toISOString(),
    });
    return { scheduled: true, changed: result.changed, original: publicVideo(connection, result.original),
      video: publicVideo(connection, result.replacement) };
  });
}

export async function scheduleVideo(accountId: string, connectionId: string, videoId: string, publishAt: string, timeZone: string | undefined, publicationIntent: unknown) {
  return callYoutube(connectionId, async () => {
  requirePublicationIntent(publicationIntent, 'Scheduling this video');
  const instant = resolvePublishInstant(publishAt, timeZone, new Date());
  const { connection, token, video } = await ownedVideo(accountId, connectionId, videoId);
  const plan = approvedReplacement(connection, videoId, instant);
  const swap = plan ? await replaceBooking(token, connection, plan) : undefined;
  if (!swap) {
    const update = buildScheduleBody(video, instant.toISOString());
    await updateVideo(token, update.part, update.body);
  }
  const fresh = swap?.replacement ?? await readBookingChange(token, videoId, connection.channelId,
    video.status?.publishAt ?? null, instant.toISOString());
  const actualMs = fresh.status?.publishAt ? Date.parse(fresh.status.publishAt) : NaN;
  const scheduled = fresh.status?.privacyStatus === 'private' && Number.isFinite(actualMs) && Math.abs(actualMs - instant.getTime()) < 2000;
  const report = visibilityReport('private', fresh.status?.privacyStatus);
  return {
    scheduled,
    ...(swap && { replacement: { changed: swap.changed, original: publicVideo(connection, swap.original) } }),
    requestedPublishAt: instant.toISOString(),
    actualPublishAt: fresh.status?.publishAt ?? null,
    requestedVisibility: 'private' as const,
    publicationIntent: true,
    connectionId: connection.id,
    channelId: connection.channelId,
    channelTitle: connection.channelTitle,
    actualVisibility: report.actualVisibility,
    visibilityMatchesRequest: report.matchesRequest,
    restriction: scheduled ? report.restriction : (report.restriction || 'YouTube did not confirm the scheduled publish time. Do not assume the video will go public.'),
    video: publicVideo(connection, fresh),
  };
  });
}

export async function setVideoThumbnail(accountId: string, connectionId: string, videoId: string, mediaAssetId: string) {
  return callYoutube(connectionId, async () => {
  const { connection, token, video } = await ownedVideo(accountId, connectionId, videoId);
  const asset = await prisma.youtubeMediaAsset.findFirst({ where: { id: mediaAssetId, userEmail: accountId } });
  if (!asset || asset.kind !== 'image' || asset.status !== 'ready') {
    throw new YoutubeUserError('not_found', 'That thumbnail asset does not belong to this account or is not a ready image.');
  }
  const { readFile } = await import('fs/promises');
  const bytes = await readFile(resolveMediaPath(asset.storagePath));
  if (bytes.length > MAX_THUMBNAIL_BYTES) throw new YoutubeUserError('too_large', 'Thumbnails must be 2 MB or smaller.');
  try {
    await setThumbnail(token, video.id || videoId, bytes, asset.contentType);
  } catch (error) {
    if (error instanceof YoutubeUserError && error.code === 'forbidden') {
      throw new YoutubeUserError('thumbnail_ineligible', `${error.message} Channel ${connection.channelTitle} (${connection.channelId}) must be phone-verified for custom thumbnails.`);
    }
    throw error;
  }
  const fresh = await getVideo(token, videoId);
  return {
    thumbnailSet: fresh.contentDetails?.hasCustomThumbnail === true,
    hasCustomThumbnail: fresh.contentDetails?.hasCustomThumbnail ?? null,
    video: publicVideo(connection, fresh),
    note: fresh.contentDetails?.hasCustomThumbnail === true
      ? 'YouTube reports a custom thumbnail on this video.'
      : 'The thumbnail request was accepted, but YouTube has not confirmed hasCustomThumbnail yet.',
  };
  });
}

function publicVideo(connection: { id: string; channelId: string; channelTitle: string }, video: YoutubeVideo) {
  const lifecycle = interpretVideo(video);
  return {
    connectionId: connection.id,
    channelId: connection.channelId,
    channelTitle: connection.channelTitle,
    videoChannelId: video.snippet?.channelId ?? null,
    youtubeVideoId: video.id ?? null,
    watchUrl: watchUrl(video.id),
    studioUrl: studioUrl(video.id),
    title: video.snippet?.title ?? null,
    statistics: video.statistics ?? null,
    description: video.snippet?.description ?? null,
    tags: video.snippet?.tags ?? [],
    categoryId: video.snippet?.categoryId ?? null,
    defaultLanguage: video.snippet?.defaultLanguage ?? null,
    defaultAudioLanguage: video.snippet?.defaultAudioLanguage ?? null,
    madeForKids: video.status?.madeForKids ?? null,
    selfDeclaredMadeForKids: video.status?.selfDeclaredMadeForKids ?? null,
    containsSyntheticMedia: video.status?.containsSyntheticMedia ?? null,
    privacyStatus: video.status?.privacyStatus ?? null,
    publishAt: video.status?.publishAt ?? null,
    publishedAt: video.status?.privacyStatus === 'public' ? video.snippet?.publishedAt ?? null : null,
    duration: video.contentDetails?.duration ?? null,
    uploadStatus: video.status?.uploadStatus ?? null,
    processingStatus: video.processingDetails?.processingStatus ?? null,
    failureReason: video.status?.failureReason ?? null,
    rejectionReason: video.status?.rejectionReason ?? null,
    processingFailureReason: video.processingDetails?.processingFailureReason ?? null,
    hasCustomThumbnail: video.contentDetails?.hasCustomThumbnail ?? null,
    regionRestriction: video.contentDetails?.regionRestriction ?? null,
    regionNote: regionNotes(video),
    lifecycle: lifecycle.state,
    processingVerified: lifecycle.state === 'processed',
  };
}

function sanitizeFilename(filename: string): string {
  const cleaned = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return cleaned || 'video.mp4';
}

export function safeClientMessage(error: unknown): string {
  return error instanceof Error ? redactSecrets(error.message).slice(0, 500) : 'YouTube request failed.';
}

export type { Visibility };
