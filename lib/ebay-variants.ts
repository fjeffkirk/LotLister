import { decodeXml } from './ebay';
export function variationValues(xml: string) {
  const block = xml.match(/<VariationSpecifics>([\s\S]*?)<\/VariationSpecifics>/)?.[1] || '';
  return [...block.matchAll(/<Value>([^<]*)<\/Value>/g)]
    .map((m) => decodeXml(m[1]))
    .filter(Boolean)
    .join(' / ');
}

// Some Fulfillment responses omit options for variations without a seller SKU.
// Join Trading results by order and transaction. Use an item-only join only if unique.
export function readOrderOptions(xml: string) {
  const options = new Map<string, string>();
  for (const match of xml.matchAll(/<Order>([\s\S]*?)<\/Order>/g)) {
    const id = match[1].match(/<OrderID>([^<]+)<\/OrderID>/)?.[1];
    if (!id) continue;
    for (const entry of match[1].matchAll(/<Transaction>([\s\S]*?)<\/Transaction>/g)) {
      const item = entry[1].match(/<ItemID>(\d+)<\/ItemID>/)?.[1];
      if (!item) continue;
      const tx = entry[1].match(/<TransactionID>(\d+)<\/TransactionID>/)?.[1];
      const variant = variationValues(entry[1]);
      const prefix = id + ':' + item;
      if (tx) options.set(prefix + ':' + tx, variant);
      options.set(prefix, options.has(prefix) ? '' : variant);
    }
  }
  return options;
}
