'use client';
import Link from 'next/link';
import { useState } from 'react';
import { channels, dateLabel, matches, sum } from '@/lib/operations';
import { useStore } from '@/components/ops/Workspace';
import { Drawer, Head, Photo, Search, Seg, Status, StoreName, useParam } from '@/components/ops/Ui';
import { Icon } from '@/components/ops/Icon';

export default function Orders() {
  const { orders, rows, today, available, loading } = useStore();
  const param = useParam('filter');
  const [filter, set] = useState(param || 'All');
  const [q, setQ] = useState('');
  const [selected, select] = useState('');
  const list = orders
    .map((o) => {
      const lines = rows.filter((r) => r.order.id === o.id);
      const work = lines.filter((r) => r.family !== 'Pick & pack');
      const due = lines.find((r) => r.due)?.due || '';
      const status = work.some((r) => r.issue)
        ? 'Review'
        : sum(work, 'start')
          ? 'To print'
          : sum(work, 'printing')
            ? 'Printing'
            : 'Ready to pack';
      const flags = [
        'All',
        status,
        ...(o.rush ? ['Rush'] : []),
        ...(due && due < today ? ['Past due'] : []),
        ...(lines.some((r) => r.due === today) ? ['Due today'] : []),
        ...(lines.some((r) => !r.due) ? ['No date'] : []),
      ];
      return { o, lines, due, status, flags };
    })
    .sort(
      (a, b) =>
        (a.due || 'z').localeCompare(b.due || 'z') ||
        Number(b.o.rush) - Number(a.o.rush) ||
        a.o.placed.localeCompare(b.o.placed),
    );
  const filtered = list.filter(
    ({ o, lines, flags }) =>
      flags.includes(filter) &&
      matches(
        [
          o.name,
          channels[o.channel],
          o.customer,
          ...lines.map((r) => [r.name, r.variant, r.line.title, r.line.sku, r.line.variant].join(' ')),
        ].join(' '),
        q,
      ),
  );
  const view = list.find((x) => x.o.id === selected);
  return (
    <div className="ll">
      <main>
        <Head
          title="Orders"
          desc={
            available.length
              ? filtered.length + ' of ' + orders.length + ' open orders · Earliest deadline first'
              : 'Pending fulfillment'
          }
        >
          <Link className="primary" href="/ops/production">
            <Icon name="production" />
            Plan production
          </Link>
        </Head>
        <Status />
        <section className="panel">
          <div className="filterrow">
            <Seg
              value={filter}
              set={set}
              options={[
                'All',
                'Past due',
                'Due today',
                'Rush',
                'To print',
                'Printing',
                'Ready to pack',
                'Review',
                'No date',
              ]}
            />
            <Search q={q} set={setQ} hint="Order, name or item" />
          </div>
          <div id="matches" className="tablewrap">
            <table className="dt">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Store</th>
                  <th>Items</th>
                  <th>Fulfill by</th>
                  <th>Stage</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(({ o, due, status, lines }) => (
                  <tr className="ordrow" key={o.id} onClick={() => select(o.id)}>
                    <td>
                      <button className="plain">{o.name}</button>
                      {o.customer && <small>{o.customer}</small>}
                      <small>
                        {dateLabel(o.placed)}
                        {o.rush ? ' · Rush' : ''}
                      </small>
                    </td>
                    <td>
                      <StoreName id={o.channel} />
                    </td>
                    <td>
                      <div className="tiny">
                        <Photo src={o.lines[0].image} />
                        <div>
                          <strong>{lines[0].name}</strong>
                          <small>
                            {lines[0].variant}
                            {o.lines.length > 1 ? ' + ' + (o.lines.length - 1) + ' more' : ''} ·{' '}
                            {o.lines.reduce((s, l) => s + l.qty, 0)}{' '}
                            {o.lines.length === 1 && o.lines[0].qty === 1 ? 'item' : 'items'}
                          </small>
                        </div>
                      </div>
                    </td>
                    <td className={due && due < today ? 'late' : ''}>{dateLabel(due)}</td>
                    <td>
                      <span
                        className={
                          'tag ' +
                          (status === 'Review'
                            ? 'red'
                            : status === 'Printing'
                              ? 'amber'
                              : status === 'To print'
                                ? 'sky'
                                : 'green')
                        }
                      >
                        {status}
                      </span>
                    </td>
                    <td>{o.total || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!filtered.length && (
            <div className="empty">
              {loading.length
                ? 'Checking orders…'
                : available.length
                  ? 'No orders match this view.'
                  : 'Order data unavailable.'}
            </div>
          )}
        </section>
        <p className="fine">
          Dates are Eastern. Ready to pack means no outstanding print work. Check remaining supplies and shipment
          details in each store.
        </p>
        {view && (
          <Drawer title={channels[view.o.channel] + ' ' + view.o.name} close={() => select('')}>
            <h2 className="mt-6">
              {view.o.customer ? view.o.customer + ' · ' : ''}
              {view.status}
              {view.o.rush ? ' · Rush' : ''}
            </h2>
            <p>
              Placed {dateLabel(view.o.placed, true)} {view.o.total ? ' · ' + view.o.total : ''}
            </p>
            {view.o.lines.map((l) => (
              <div className="orderline" key={l.id}>
                <div className="tiny">
                  <Photo src={l.image} />
                  <div>
                    <strong>
                      {l.qty} × {l.title}
                    </strong>
                    <small>
                      {l.variant} · {l.due ? 'Due ' + dateLabel(l.due) : 'No date'}
                    </small>
                  </div>
                </div>
                {view.lines
                  .filter((r) => r.line === l)
                  .map((r) => (
                    <p key={r.id} className="mt-2">
                      {r.issue ||
                        (r.family === 'Pick & pack'
                          ? 'Pick ' + r.qty
                          : r.name +
                            ' · ' +
                            r.start +
                            ' to start, ' +
                            r.printing +
                            ' printing, ' +
                            r.ready +
                            ' ready')}
                    </p>
                  ))}
              </div>
            ))}
            <div className="pageacts mt-6">
              {view.o.href && (
                <a className="primary" target="_blank" rel="noreferrer" href={view.o.href}>
                  Open in {channels[view.o.channel]} ↗
                </a>
              )}
              <Link className="soft" href={'/ops/production?q=' + encodeURIComponent(view.o.name)}>
                View production
              </Link>
            </div>
          </Drawer>
        )}
      </main>
    </div>
  );
}
