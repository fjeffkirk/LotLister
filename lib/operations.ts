export const channels = { shopify: 'Shopify', ebay: 'eBay', etsy: 'Etsy' } as const;
export type Channel = keyof typeof channels;
export const stores = Object.keys(channels) as Channel[];
export type Line = {
  id: string;
  title: string;
  variant: string;
  sku?: string | null;
  image?: string | null;
  qty: number;
  due: string;
  review?: string;
};
export type Order = {
  id: string;
  name: string;
  href: string | null;
  channel: Channel;
  placed: string;
  rush: boolean;
  customer?: string | null;
  total?: string;
  lines: Line[];
};
export type Queue = { orders: Order[]; warnings: string[] };
export type Listing = {
  variant?: string;
  id: string;
  channel: Channel;
  title: string;
  sku: string | null;
  image?: string | null;
  href: string | null;
  price: number | null;
};
export type Stock = {
  id: string;
  title: string;
  sku: string | null;
  imageUrl: string | null;
  available: number;
  threshold: number;
  costBasis: number | null;
  href: string | null;
  reorderQuantity: number | null;
};
export type Catalog = { items: Listing[]; stock?: Stock[]; warnings: string[] };

const eastern = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export function dateKey(value?: string | number | Date | null) {
  if (!value) return '';
  const d = new Date(value);
  return isNaN(d.getTime()) ? '' : eastern.format(d);
}
export function dateLabel(day: string, full = false) {
  if (!day) return 'No date';
  return new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    ...(full ? { weekday: 'short', year: 'numeric' } : {}),
  });
}
export const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
export const normalize = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
export const matches = (s: string, q: string) =>
  normalize(q)
    .split(/\s+/)
    .every((t) => normalize(s).includes(t));
export const onDemand = (s: string) =>
  !/refill kit/i.test(s) && /\b(?:box\s*budd(?:y|ies)|card caddy|caddy daddy|omega stacked)\b/i.test(s);
export const isRush = (s: string) => /\brush\b|\bexpedit(?:e|ed) processing\b/i.test(s);

export const families = ['Caddies', 'Box Buddy', 'Stacked sections', 'Covers', 'Pick & pack', 'Review'] as const;
type Part = { family: (typeof families)[number]; name: string; variant: string; factor: number; issue?: string };
export function parts(line: Line): Part[] {
  const { title, variant, review } = line;
  const text = normalize(title + ' ' + variant);
  if (/refill kit/.test(text) && !review) return [{ family: 'Pick & pack', name: title, variant, factor: 1 }];
  const colors = text.match(
    /\b(?:light purple|light pink|light blue|dark blue|navy blue|forest green|lime green|matte black|black|blue|white|red|orange|yellow|green|purple|pink|gr[ea]y|teal|gold|silver|brown)\b/g,
  );
  const color = colors?.map((c) => c.charAt(0).toUpperCase() + c.slice(1)).join(' / ') || '';
  const check = (issue: string): Part[] => [
    { family: 'Review', name: title, variant: variant || line.sku || '', factor: 1, issue },
  ];
  if (review) return check(review);
  if (/\bbox\s*budd(y|ies)\b/.test(text)) {
    const option = normalize(variant);
    const wall = (s: string) =>
      /\b(single|standard|1 row)\b/.test(s) && !/\b(double|thick|multi)\b/.test(s)
        ? 'Single'
        : /\b(double|thick|multi)\b/.test(s) && !/\b(single|standard)\b/.test(s)
          ? 'Double'
          : '';
    const side = wall(option) || wall(text);
    const size =
      option.match(/\b(1|15|30|50|100|200)\b/)?.[1] ||
      text.match(/\b(15|30|50|100|200)[ -]*(?:pack|pk|count|pcs)\b/)?.[1];
    if (!side || !size || !color || new Set(option.match(/\b(15|30|50|100|200)\b/g)).size > 1)
      return check('Confirm pack, wall and color');
    return [{ family: 'Box Buddy', name: 'Box Buddy · ' + side + ' wall', variant: color, factor: Number(size) }];
  }
  if (/\bstacked\b/.test(text) && /caddy|omega/.test(text)) {
    const s = normalize(variant);
    if (!s) return check('Confirm sections and color');
    const set = /\b(?:3|three)[ -]*(?:stack|section|piece|pack)|full set/.test(s);
    const names = [
      set || /\btools?\b|combo/.test(s) ? 'Tools' : '',
      set || /top\s*loader/.test(s) ? 'Toploader' : '',
      set || /penny|sleeve/.test(s) ? 'Penny sleeve' : '',
    ].filter(Boolean);
    if (/lid/.test(s) && color)
      return [{ family: 'Stacked sections', name: 'Stacked lid', variant: color, factor: 1 }];
    if (
      !names.length ||
      !color ||
      /cap|lid|cover/.test(s) ||
      (/2[ -]*(section|piece|stack)/.test(s) && names.length !== 2)
    )
      return check('Confirm sections and color');
    return names.map((name) => ({
      family: 'Stacked sections',
      name: name + ' section',
      variant: color,
      factor: 1,
    }));
  }
  if (/\b(card caddy|caddy daddy)\b/.test(text)) {
    if (/penny sleeve covers?/.test(text)) {
      if (!color) return check('Confirm cover color');
      const front = /front|complete set/.test(text),
        rear = /rear|complete set/.test(text);
      if (!front && !rear) return check('Confirm cover position');
      return [front ? 'Front cover' : '', rear ? 'OMEGA rear cover' : '']
        .filter(Boolean)
        .map((name) => ({ family: 'Covers', name, variant: color, factor: 1 }));
    }
    const size =
      text.match(/\b(omega|mega|standard|mini)\b/)?.[1] ||
      (/^card caddy daddy, card ripping and supply organizer|^original card caddy daddy trading card organizer holder/.test(
        text,
      )
        ? 'standard'
        : '');
    const poke =
      /pokemon|poke ball|pokeball/.test(text) || ['red', 'black', 'white'].every((c) => colors?.includes(c));
    const lid = /\blids?\b|\bcover\b/.test(text);
    if (!size || (!color && !poke) || /bundle|custom|with lid/.test(text)) return check('Confirm caddy options');
    const model = size === 'standard' ? 'Standard' : size.toUpperCase();
    const label = poke && model === 'MEGA' ? 'Pokémon MEGA' : model;
    return [
      {
        family: 'Caddies',
        name: label + (lid ? ' lid' : ''),
        variant: poke && !color ? 'Pokémon' : color,
        factor: 1,
      },
    ];
  }
  return [{ family: 'Pick & pack', name: title, variant: variant || line.sku || '', factor: 1 }];
}

export type Progress = Record<string, { qty: number; ready: number; printing: number }>;
export function demands(orders: Order[], progress: Progress) {
  return orders
    .flatMap((order) =>
      order.lines.flatMap((line) =>
        parts(line).map((part) => {
          const product = JSON.stringify([part.family, part.name, part.variant, part.issue || '']);
          const id = JSON.stringify([order.id, line.id, product]);
          const qty = line.qty * part.factor;
          const prev = progress[id];
          // A shipment consumes finished units first. Never transfer work to a new order.
          const used = Math.max(0, (prev?.qty || 0) - qty);
          const ready = Math.min(qty, Math.max(0, (prev?.ready || 0) - used));
          const printing = Math.min(
            qty - ready,
            Math.max(0, (prev?.printing || 0) - Math.max(0, used - (prev?.ready || 0))),
          );
          return {
            ...part,
            id,
            product,
            order,
            line,
            qty,
            ready,
            printing,
            start: qty - ready - printing,
            due: line.due,
            placed: order.placed,
          };
        }),
      ),
    )
    .sort(
      (a, b) =>
        (a.due || 'z').localeCompare(b.due || 'z') ||
        Number(b.order.rush) - Number(a.order.rush) ||
        a.placed.localeCompare(b.placed) ||
        a.id.localeCompare(b.id),
    );
}
export type Demand = ReturnType<typeof demands>[number];
export const sum = (rows: Demand[], field: 'qty' | 'ready' | 'start' | 'printing' = 'qty') =>
  rows.reduce((t, r) => t + r[field], 0);
export const orderCount = (rows: Demand[]) => new Set(rows.map((r) => r.order.id)).size;
export function batches(rows: Demand[]) {
  const map = new Map<string, Demand[]>();
  for (const r of rows) {
    const list = map.get(r.product) || [];
    list.push(r);
    map.set(r.product, list);
  }
  return [...map.values()].sort((a, b) => sum(b, 'start') - sum(a, 'start') || sum(b) - sum(a));
}
export function distribute(rows: Demand[], ready: number, printing: number): Progress {
  if (![ready, printing].every((n) => Number.isSafeInteger(n) && n >= 0) || ready + printing > sum(rows))
    throw new Error('Invalid quantities');
  const out: Progress = {};
  for (const r of rows) {
    const done = Math.min(ready, r.qty),
      running = Math.min(printing, r.qty - done);
    out[r.id] = { qty: r.qty, ready: done, printing: running };
    ready -= done;
    printing -= running;
  }
  return out;
}
export function compareListings(items: Listing[]) {
  const groups = new Map<string, Listing[]>();
  for (const item of items) {
    // A color alone cannot match a product. Use only complete physical variants.
    const candidate = parts({ id: item.id, title: item.title, variant: item.variant || '', due: '', qty: 1 });
    const part = candidate[0];
    const physical =
      candidate.length === 1 &&
      part &&
      !part.issue &&
      ['Caddies', 'Box Buddy', 'Covers'].includes(part.family) &&
      !/(bundle|custom|combo|set of|with lid)/i.test(item.title);
    const key = physical
      ? 'options:' + JSON.stringify([part.family, part.name, part.variant, part.factor])
      : item.sku?.trim()
        ? 'sku:' + item.sku.trim().toUpperCase()
        : '';
    const list = groups.get(key) || [];
    list.push(item);
    groups.set(key, list);
  }
  return [...groups].flatMap(([sku, list]) => {
    const unique = sku && new Set(list.map((i) => i.channel)).size === list.length;
    return (unique ? [list] : list.map((i) => [i])).map((entries) => {
      const prices = new Set(entries.flatMap((e) => (e.price == null ? [] : [Math.round(e.price * 100)])));
      return {
        entries,
        options: sku.startsWith('options:'),
        different: prices.size > 1,
        matched: entries.length > 1,
        duplicate: !!sku && !unique,
      };
    });
  });
}
export function reportedSpend(rows?: Record<string, string | number | null>[]) {
  if (!rows?.length) return null;
  const report: Record<string, number> = {};
  for (const row of rows) {
    const day = String(row.day || '').slice(0, 10),
      amount = row.shop_campaign_ad_spend;
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      amount == null ||
      String(amount).trim() === '' ||
      !Number.isFinite(Number(amount)) ||
      day in report
    )
      return null;
    report[day] = Number(amount);
  }
  return report;
}
