'use client';
import { useState } from 'react';
import { channels, stores, matches, money, onDemand } from '@/lib/operations';
import { Head, Photo, Search, Seg, Status, useParam } from '@/components/ops/Ui';
import { useStore } from '@/components/ops/Workspace';

export default function Products() {
  const { listings, available, loading } = useStore();
  const filter = useParam('filter');
  const [view, set] = useState(filter || 'All'),
    [q, setQ] = useState(''),
    [limit, more] = useState(75);
  const results = listings.filter(
    ({ entries, different, matched }) =>
      (view === 'All' ||
        (view === 'Price differences' && different) ||
        (view === 'Unmatched' && !matched) ||
        (view === 'Made to order' && entries.some((r) => onDemand(r.title)))) &&
      matches(entries.map((r) => [r.title, r.variant, r.sku].join(' ')).join(' '), q),
  );
  return (
    <div className="ll">
      <main>
        <Head
          title="Products"
          desc="Compare active listings by variant or SKU. Select a price to open the listing."
        />
        <Status />
        <section className="panel">
          <div className="filterrow">
            <Seg options={['All', 'Price differences', 'Unmatched', 'Made to order']} value={view} set={set} />
            <Search q={q} set={setQ} hint="Product or SKU" />
          </div>
          <div id="matches" className="tablewrap">
            <table className="dt">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>SKU</th>
                  {stores.map((s) => (
                    <th key={s}>{channels[s]}</th>
                  ))}
                  <th>Comparison</th>
                </tr>
              </thead>
              <tbody>
                {results.slice(0, limit).map(({ entries, matched, options, duplicate, different }) => {
                  const base = entries[0];
                  return (
                    <tr key={base.channel + base.id} className="skurow">
                      <td>
                        <div className="tiny">
                          <Photo src={base.image} />
                          <div>
                            <strong>{base.title}</strong>
                            <small>{base.variant || base.sku || 'No SKU'}</small>
                          </div>
                        </div>
                      </td>
                      <td>{base.sku || '—'}</td>
                      {stores.map((s) => {
                        const listing = entries.find((i) => i.channel === s);
                        return (
                          <td key={s}>
                            {listing ? (
                              <a
                                href={listing.href || undefined}
                                className="linker"
                                title={listing.title}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {listing.price == null ? 'Open' : money(listing.price)}
                              </a>
                            ) : available.includes(s) ? (
                              '—'
                            ) : (
                              '…'
                            )}
                          </td>
                        );
                      })}
                      <td>
                        <span className={'tag ' + (different ? 'amber' : matched ? 'sky' : '')}>
                          {different
                            ? 'Different'
                            : duplicate
                              ? 'Ambiguous'
                              : !matched
                                ? 'Unmatched'
                                : entries.some((e) => e.price == null)
                                  ? 'Check price'
                                  : options
                                    ? 'By variant'
                                    : 'By SKU'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="foot">
            {results.length
              ? Math.min(results.length, limit) + ' of ' + results.length + ' rows'
              : loading.length
                ? 'Reading listings…'
                : available.length
                  ? 'No products match this view.'
                  : 'No catalog available.'}
            {limit < results.length && (
              <button className="linker" onClick={() => more(limit + 100)}>
                Show more
              </button>
            )}
          </div>
        </section>
        <p className="fine">
          Shopify uses the latest catalog sync. eBay and Etsy use active listings. Caddies, covers and Box Buddies
          use model, color and applicable pack and wall options. Other listings require a unique SKU. A dash means
          no confirmed match. Prices in USD.
        </p>
      </main>
    </div>
  );
}
