'use client';
import { useState } from 'react';
import Link from 'next/link';
import { matches, money, onDemand } from '@/lib/operations';
import { Head, Photo, Search, Seg, Status } from '@/components/ops/Ui';
import { useStore } from '@/components/ops/Workspace';
export default function Inventory() {
  const { stock, loading } = useStore();
  const [view, set] = useState('Stocked items'),
    [q, setQ] = useState('');
  const rows =
    stock?.filter(
      (r) =>
        (view === 'All alerts' || onDemand(r.title) === (view === 'Made to order')) &&
        matches(r.title + ' ' + (r.sku || ''), q),
    ) || [];
  return (
    <div className="ll">
      <main>
        <Head
          title="Inventory"
          desc="Shopify items at or below their reorder point. Printed products are grouped separately."
        >
          <Link href="/settings#Shopify" className="soft">
            Stock settings
          </Link>
        </Head>
        <Status />
        <section className="panel">
          <div className="filterrow">
            <Seg value={view} set={set} options={['Stocked items', 'Made to order', 'All alerts']} />
            <Search q={q} set={setQ} hint="Product or SKU" />
          </div>
          <div className="tablewrap">
            <table className="dt">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Available</th>
                  <th>Reorder at</th>
                  <th>Reorder qty</th>
                  <th>Unit cost</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <a className="tiny" href={r.href || undefined} target="_blank" rel="noreferrer">
                        <Photo src={r.imageUrl} />
                        <div>
                          <strong>{r.title}</strong>
                          <small>{r.sku}</small>
                        </div>
                      </a>
                    </td>
                    <td>
                      <span className={'tag ' + (r.available <= 0 ? 'red' : 'amber')}>{r.available}</span>
                    </td>
                    <td>{r.threshold}</td>
                    <td>{r.reorderQuantity ?? '—'}</td>
                    <td>{r.costBasis == null ? '—' : money(r.costBasis)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="foot">
            {loading.length
              ? 'Checking stock…'
              : !stock
                ? 'Inventory unavailable.'
                : rows.length
                  ? rows.length + ' inventory alerts'
                  : 'No low-stock alerts match this view.'}
          </div>
        </section>
        <p className="fine">
          Caddy and Box Buddy listing quantities are sales limits. Use{' '}
          <Link className="linker" href="/ops/production">
            Production
          </Link>{' '}
          to plan print runs.
        </p>
      </main>
    </div>
  );
}
