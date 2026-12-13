import { fromZonedTime } from 'date-fns-tz';
import { addCalendarDays } from '@/lib/ad-budget';
import { aggregate, sum, type DailyRow, type Measures } from './report';
import { check, numeric, readJson, ReportError, required, usd, validateAccount, withAds } from './http';

export function xRange(days: string[], zone: string) {
  const midnight = (d: string) =>
    fromZonedTime(d + 'T00:00:00', zone)
      .toISOString()
      .replace('.000Z', 'Z');
  return { start_time: midnight(days[0]), end_time: midnight(addCalendarDays(days[days.length - 1], 1)) };
}

type Series = unknown[] | null;
type Metrics = {
  billed_charge_local_micro?: Series;
  conversion_purchases?: {
    metric?: Series;
    post_view?: Series;
    post_engagement?: Series;
    sale_amount?: Series;
  } | null;
};
export function xMetrics(metrics: Metrics, index: number, size: number): Measures {
  function at(values?: Series) {
    if (values == null) return null;
    check(Array.isArray(values) && values.length === size);
    return values[index];
  }
  const conversions = metrics.conversion_purchases;
  const total = numeric(at(conversions?.metric));
  // Count purchase events, never items ordered, assisted events or other pixels.
  const purchases =
    total ?? sum([numeric(at(conversions?.post_view)), numeric(at(conversions?.post_engagement))]);
  return {
    spend: numeric(at(metrics.billed_charge_local_micro)),
    purchases,
    sales: usd(at(conversions?.sale_amount)),
  };
}

export async function xReport(days: string[], id: string, token: string) {
  if (!/^[a-z0-9]+$/i.test(id) || !token) throw new ReportError('config');
  const get = async (path: string, params: Record<string, string> = {}) => {
    const url = new URL('https://ads-api.x.com/12/' + path);
    url.search = new URLSearchParams(params).toString();
    const res = await readJson(String(url), { headers: { Authorization: 'Bearer ' + token } });
    check(!res.errors?.length && (!res.request?.params?.account_id || res.request.params.account_id === id));
    return res;
  };
  const account = 'accounts/' + id;
  const { data: profile } = await get(account);
  check(profile?.id === id);
  // X returns billing currency on campaigns, not necessarily on the account.
  const zone = validateAccount(profile.timezone, profile.currency ?? 'USD', days);
  const campaigns = new Map<string, string>();
  const groups = new Map<string, { name: string; campaignId: string }>();
  type Label = Pick<DailyRow, 'name' | 'parent'>;
  const ads = new Map<string, Label>();

  async function metadata(resource: string, filter: string, ids: string[]) {
    const result = await get(account + '/' + resource, {
      [filter]: ids.join(','),
      with_deleted: 'true',
      count: '20',
    });
    check(Array.isArray(result.data) && !result.next_cursor);
    const pending = new Set(ids);
    for (const row of result.data) check(pending.delete(required(row.id)));
    check(!pending.size);
    return result.data as Record<string, unknown>[];
  }
  async function loadCampaigns(ids: string[]) {
    const unknown = [...new Set(ids)].filter((k) => !campaigns.has(k));
    if (!unknown.length) return;
    for (const c of await metadata('campaigns', 'campaign_ids', unknown)) {
      if (c.currency !== 'USD') throw new ReportError('currency');
      campaigns.set(required(c.id), required(c.name));
    }
  }
  async function loadPromotions(ids: string[]) {
    const unknown = ids.filter((k) => !ads.has(k));
    if (!unknown.length) return;
    const posts = await metadata('promoted_tweets', 'promoted_tweet_ids', unknown);
    const groupIds = [...new Set(posts.map((p) => required(p.line_item_id)))];
    const missing = groupIds.filter((id) => !groups.has(id));
    if (missing.length) {
      for (const group of await metadata('line_items', 'line_item_ids', missing)) {
        groups.set(required(group.id), {
          name: required(group.name),
          campaignId: required(group.campaign_id),
        });
      }
    }
    await loadCampaigns(groupIds.map((id) => groups.get(id)!.campaignId));
    for (const post of posts) {
      const groupId = required(post.line_item_id);
      const { name: groupName, campaignId } = groups.get(groupId)!;
      const postId = required(post.tweet_id);
      check(/^\d+$/.test(postId));
      ads.set(required(post.id), {
        name: 'Promoted post ' + postId,
        parent: { campaignId, campaignName: campaigns.get(campaignId)!, groupId, groupName, postId },
      });
    }
  }
  // Names can disappear after a post is deleted. The promoted entity and the
  // underlying post have different IDs. Keep the former even for reused posts.
  async function labelPosts(rows: DailyRow[]) {
    const ids = Array.from(new Set(rows.map((r) => r.parent!.postId!)));
    const titles = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
      try {
        const page = await get(account + '/tweets', {
          tweet_ids: ids.slice(i, i + 100).join(','),
          tweet_type: 'PUBLISHED',
          trim_user: 'true',
        });
        for (const post of page.data) {
          const title = [post.name, post.full_text, post.text].find((t) => typeof t === 'string' && t.trim());
          if (title && typeof post.id_str === 'string')
            titles.set(post.id_str, title.trim().replace(/\s+/g, ' ').slice(0, 120));
        }
      } catch {
        // Optional labels only. Never drop measured spend or ask for broader scopes.
        break;
      }
    }
    for (const row of rows) row.name = titles.get(row.parent!.postId!) ?? row.name;
  }
  async function read(entity: 'CAMPAIGN' | 'PROMOTED_TWEET') {
    const rows: DailyRow[] = [];
    const isAd = entity === 'PROMOTED_TWEET';
    // The synchronous API caps requests at 7*24 hours. Six calendar days also
    // cover the 25-hour clock change. Never include the current partial day.
    for (let start = 0; start < days.length; start += 6) {
      const range = days.slice(start, start + 6);
      const params = { entity, ...xRange(range, zone) };
      const active = await get('stats/' + account + '/active_entities', params);
      check(Array.isArray(active.data) && !active.next_cursor);
      const groups = new Map<string, Set<string>>();
      for (const item of active.data) {
        check(Array.isArray(item.placements) && item.placements.length);
        for (const p of item.placements) {
          const placement = required(p);
          const set = groups.get(placement) ?? new Set<string>();
          set.add(required(item.entity_id));
          groups.set(placement, set);
        }
      }
      const merged = new Map<string, DailyRow>();
      for (const [placement, ids] of groups) {
        const all = Array.from(ids);
        for (let offset = 0; offset < all.length; offset += 20) {
          const batch = all.slice(offset, offset + 20);
          if (isAd) await loadPromotions(batch);
          else await loadCampaigns(batch);
          const stats = await get('stats/' + account, {
            ...params,
            placement,
            granularity: 'DAY',
            metric_groups: 'BILLING,WEB_CONVERSION',
            entity_ids: batch.join(','),
          });
          check(Array.isArray(stats.data) && stats.time_series_length === range.length && !stats.next_cursor);
          const outstanding = new Set(batch);
          for (const item of stats.data) {
            check(outstanding.delete(item.id) && item.id_data?.length === 1);
            const { segment, metrics } = item.id_data[0];
            check(segment == null && metrics);
            for (const [i, day] of range.entries()) {
              const values = xMetrics(metrics, i, range.length);
              // Some entities only ran on a subset of days in the batch.
              if (values.spend === null && values.sales === null && values.purchases === null) {
                const activity = active.data.find(
                  (entry: { entity_id: string }) => entry.entity_id === item.id,
                );
                const bounds = xRange([day], zone);
                if (
                  Date.parse(activity.activity_start_time) >= Date.parse(bounds.end_time) ||
                  Date.parse(activity.activity_end_time) < Date.parse(bounds.start_time)
                )
                  continue;
              }
              const key = day + '/' + item.id;
              const other = merged.get(key);
              merged.set(key, {
                id: item.id,
                day,
                ...(isAd ? ads.get(item.id)! : { name: campaigns.get(item.id)! }),
                ...(other ? aggregate([other, values]) : values),
              });
            }
          }
          check(!outstanding.size);
        }
      }
      rows.push(...merged.values());
    }
    if (isAd) await labelPosts(rows);
    return rows;
  }
  const rows = await read('CAMPAIGN');
  return withAds({ zone, rows, net: {} }, days, () => read('PROMOTED_TWEET'));
}
