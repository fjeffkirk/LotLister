import {
  check,
  numeric,
  readJson,
  ReportError,
  required,
  usd,
  validateAccount,
  validateSnapshot,
} from './http';
import type { Snapshot } from './report';

type Action = { action_type: string; value?: unknown };
function value(actions: Action[] | undefined, kind: string) {
  const matching = (actions ?? []).filter((a) => a.action_type === kind);
  check(matching.length <= 1);
  return matching[0]?.value;
}

// Ads Manager's Purchases and Purchases conversion value. Never add website,
// shop, app or pixel subcategories to the aggregate action.
export function purchasePair(actions?: Action[], values?: Action[]) {
  const kind = [actions, values].some((list) => list?.some((a) => a.action_type === 'omni_purchase'))
    ? 'omni_purchase'
    : 'purchase';
  return { purchases: numeric(value(actions, kind)), sales: usd(value(values, kind)) };
}
export async function metaReport(days: string[], id: string, token: string | undefined) {
  if (!/^\d+$/.test(id) || !token) throw new ReportError('config');
  const url = 'https://graph.facebook.com/v27.0/act_' + id;
  const get = async (path: string, params: Record<string, string>) => {
    const data = await readJson(url + path + '?' + new URLSearchParams(params), {
      headers: { Authorization: 'Bearer ' + token },
    });
    check(!data.errors?.length);
    return data;
  };
  const meta = await get('', { fields: 'account_id,currency,timezone_name' });
  check(meta.account_id === id);
  const zone = validateAccount(meta.timezone_name, meta.currency, days);
  const result: Snapshot = { zone, rows: [], net: {} };
  const params: Record<string, string> = {
    level: 'campaign',
    time_increment: '1',
    limit: '200',
    time_range: JSON.stringify({ since: days[0], until: days[days.length - 1] }),
    fields: 'account_id,campaign_id,campaign_name,date_start,date_stop,spend,actions,action_values',
  };
  const cursors = new Set<string>();
  for (;;) {
    const page = await get('/insights', params);
    check(Array.isArray(page.data));
    for (const row of page.data) {
      check(row.account_id === id && row.date_start === row.date_stop);
      result.rows.push({
        day: required(row.date_start),
        id: required(row.campaign_id),
        name: required(row.campaign_name),
        spend: usd(row.spend),
        ...purchasePair(row.actions, row.action_values),
      });
    }
    if (!page.paging?.next) break;
    // paging.next can contain a token. Only reuse the cursor at our fixed host.
    const cursor = required(page.paging.cursors?.after);
    check(!cursors.has(cursor) && cursors.size < 200);
    cursors.add(cursor);
    params.after = cursor;
  }
  return validateSnapshot(result, days);
}
