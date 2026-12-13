import db from '../prisma';
import { getValidAccessToken } from './connections';
import { checkedItems, readGoogle } from './collector';
import { DAY } from './observations';
import { YoutubeUserError } from './types';

// The caller has already bound the signed-in account and the authorized channel.
export async function verifiedAnalyticsIds(
  accountId: string,
  connectionId: string,
  channelId: string,
  videoIds: string[],
) {
  const count = await db.youtubeTrackedVideo.count({
    where: {
      connectionId,
      videoId: { in: videoIds },
      missingSince: null,
      checkedAt: { gt: new Date(Date.now() - DAY) },
    },
  });
  if (count === videoIds.length) return;
  const token = await getValidAccessToken(accountId, connectionId);
  const page = await readGoogle(token, 'videos', { part: 'snippet', id: videoIds.join(',') });
  if (checkedItems(page.items, videoIds, channelId).size !== videoIds.length)
    throw new YoutubeUserError('not_found', 'Verify the requested videos on this channel.');
}
