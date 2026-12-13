'use client';
import { Fragment, useState, type CSSProperties } from 'react';
import {
  batches,
  channels,
  dateLabel,
  distribute,
  families,
  matches,
  orderCount,
  sum,
  type Demand,
} from '@/lib/operations';
import { useStore } from '@/components/ops/Workspace';
import { Drawer, Head, Photo, Search, Seg, Status, Variant, useParam } from '@/components/ops/Ui';
import { Icon } from '@/components/ops/Icon';

function packs(rows: Demand[]) {
  const counts = new Map<number, number>();
  for (const r of rows) counts.set(r.factor, (counts.get(r.factor) || 0) + r.line.qty);
  return [...counts].map(([size, n]) => n + ' × ' + size).join(', ');
}
function measure(rows: Demand[]) {
  return rows[0].family === 'Box Buddy' ? packs(rows) + ' clips' : rows[0].issue;
}

function Detail({ rows, close }: { rows: Demand[]; close: () => void }) {
  const { save } = useStore();
  const item = rows[0],
    qty = sum(rows),
    pick = item.family === 'Pick & pack';
  const [ready, setReady] = useState(String(sum(rows, 'ready')));
  const [printing, setPrinting] = useState(String(sum(rows, 'printing')));
  const remaining = qty - Number(ready) - Number(printing);
  const valid = [ready, printing].every((v) => /^\d+$/.test(v)) && remaining >= 0;
  return (
    <Drawer title="Production details" close={close}>
      <div className="overview">
        <Photo src={item.line.image} />
        <div>
          <h2>{item.name}</h2>
          <p>
            <Variant item={item} />
          </p>
        </div>
      </div>
      <div className="scope">
        <div className="value">
          {qty} {item.family === 'Box Buddy' ? 'clips' : 'pending'} · {orderCount(rows)} orders
        </div>
        <p>{measure(rows)}</p>
      </div>
      {!item.issue && !pick && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) {
              save(distribute(rows, +ready, +printing));
              close();
            }
          }}
        >
          <div className="inputs">
            {[
              ['Ready', ready, setReady],
              ['Printing', printing, setPrinting],
            ].map(([label, v, set]) => (
              <label key={String(label)}>
                {String(label)}
                <input
                  type="number"
                  min="0"
                  step="1"
                  max={qty}
                  required
                  value={String(v)}
                  onChange={(e) => (set as typeof setReady)(e.target.value)}
                />
              </label>
            ))}
          </div>
          <div className="line mt-4 mb-3">
            <strong>{valid ? remaining + ' to start' : 'Check quantities'}</strong>
            <button disabled={!valid} type="submit" className="primary">
              Save progress
            </button>
          </div>
          <p>
            Applies to these orders only, earliest deadline first. Saved in this browser for your account. Your
            store orders stay unchanged.
          </p>
        </form>
      )}
      <h3 className="mt-6 mb-2">Orders in this selection</h3>
      {rows.map((r) => (
        <div className="line orderline" key={r.id}>
          <div>
            <a className="linker" href={r.order.href || undefined} target="_blank" rel="noreferrer">
              {channels[r.order.channel]} {r.order.name} ↗
            </a>
            {r.order.rush && <span className="tag amber">Rush</span>}
            <p>
              {r.due ? 'Due ' + dateLabel(r.due) : 'No deadline'} · Placed {dateLabel(r.placed)}
            </p>
            <p>
              {r.line.variant} {r.line.sku}
            </p>
          </div>
          <strong>× {r.qty}</strong>
        </div>
      ))}
    </Drawer>
  );
}

export default function Production() {
  const { scope, rows, at, today, loading, warnings, available } = useStore();
  const [basis, setBasis] = useState<'due' | 'placed'>('due'),
    [day, setDay] = useState('*');
  const [category, setCategory] = useState('All items');
  const initial = useParam('q');
  const [q, setQ] = useState(initial);
  const [selected, select] = useState('');
  const kind = (r: Demand) => (r.issue ? 'Review' : r.family === 'Pick & pack' ? 'Pick & pack' : '3D prints');
  const basisLabel = basis === 'due' ? 'Fulfill by' : 'Order date';
  const allDates = [...new Set(rows.map((r) => r[basis]))].sort((a, b) => (a || 'z').localeCompare(b || 'z'));
  const focus = day !== '*' && allDates.includes(day);
  const filtered = rows.filter(
    (r) =>
      (!focus || r[basis] === day) &&
      (category === 'All items' || kind(r) === category) &&
      matches([r.name, r.variant, r.family, r.line.title, r.line.variant, r.line.sku, r.order.name].join(' '), q),
  );
  const groups = batches(filtered);
  const detail = groups.find((rs) => rs[0].product === selected);
  const dates = [...new Set(filtered.map((r) => r[basis]))].sort((a, b) => (a || 'z').localeCompare(b || 'z'));
  const by = (name: string) => filtered.filter((r) => r.family === name);
  const late = (d: string) => basis === 'due' && d && d < today;
  const cols = focus ? ['Orders', 'Rush', 'Ready', 'Printing'] : dates;
  const tallies = (items: Demand[]) =>
    focus
      ? [
          orderCount(items),
          orderCount(items.filter((r) => r.order.rush)),
          sum(items, 'ready'),
          sum(items, 'printing'),
        ]
      : dates.map((d) => sum(items.filter((r) => r[basis] === d)));
  const total = (f: string) => sum(by(f), 'start');
  const review = rows.filter((r) => r.issue);
  const scopeName = scope === 'all' ? 'All stores' : channels[scope];
  const loaded = available.length > 0;
  const stats = [
    [
      'bag',
      'Open orders',
      orderCount(filtered),
      orderCount(filtered.filter((r) => r.due && r.due < today)) +
        ' past due · ' +
        orderCount(filtered.filter((r) => r.order.rush)) +
        ' rush',
    ],
    ['box', 'Caddies', sum(by('Caddies')), total('Caddies') + ' to start'],
    [
      'layers',
      'Box Buddy clips',
      sum(by('Box Buddy')),
      by('Box Buddy').reduce((s, r) => s + r.line.qty, 0) + ' packs · ' + total('Box Buddy') + ' to start',
    ],
    ['shelf', 'Stacked sections', sum(by('Stacked sections')), total('Stacked sections') + ' to start'],
  ] as const;
  return (
    <div className="ll">
      <main id="production">
        <Head title="Production" desc={'Pending fulfillment · ' + dateLabel(today, true)}>
          {(q || focus || category !== 'All items' || basis !== 'due') && (
            <button
              className="textButton"
              onClick={() => {
                setCategory('All items');
                setQ('');
                setDay('*');
                setBasis('due');
              }}
            >
              Clear filters
            </button>
          )}
          <button
            className="primary"
            onClick={() => window.print()}
            disabled={!filtered.length || !!loading.length}
          >
            <Icon name="printer" />
            Print sheet
          </button>
        </Head>
        <Status />
        {review.length > 0 && (
          <div className="notice warn">
            {review.length} {review.length === 1 ? 'line needs' : 'lines need'} review before production.{' '}
            <button
              className="linker"
              onClick={() => {
                setCategory('Review');
                setDay('*');
                setQ('');
              }}
            >
              Show lines
            </button>
          </div>
        )}
        <section className="stats">
          {stats.map(([icon, label, n, desc], i) => (
            <div
              key={label}
              className="stat"
              style={{ '--tint': ['#85afff', '#77dfc6', '#c49aff', '#f8bf78'][i] } as CSSProperties}
            >
              <div className="stathead">
                <Icon name={icon} />
                {label}
              </div>
              <strong>{loaded ? n.toLocaleString() : '…'}</strong>
              <p>{loaded ? desc : 'Waiting for orders'}</p>
            </div>
          ))}
        </section>
        <section className="box">
          <div className="tools">
            <Seg
              value={category}
              set={setCategory}
              options={['All items', '3D prints', 'Pick & pack', ...(review.length ? ['Review'] : [])]}
            />
            <div className="space" />
            <div className="right">
              <label className="control">
                <Icon name="calendar" />
                <select
                  aria-label="Group days by"
                  value={basis}
                  onChange={(e) => {
                    setDay('*');
                    setBasis(e.target.value as typeof basis);
                  }}
                >
                  <option value="due">Fulfill by</option>
                  <option value="placed">Order date</option>
                </select>
              </label>
              <label className="control">
                <select
                  aria-label="Choose a day"
                  value={focus ? day : '*'}
                  onChange={(e) => setDay(e.target.value)}
                >
                  <option value="*">All days</option>
                  {allDates.map((d) => (
                    <option key={d} value={d}>
                      {dateLabel(d)}
                      {late(d) ? ' · Late' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <Search q={q} set={setQ} hint="Search items" />
            </div>
          </div>
          {focus && (
            <div id="dayFocus">
              {basisLabel} · <b>{dateLabel(day, true)}</b>
              <button className="textButton" onClick={() => setDay('*')}>
                Show all days
              </button>
            </div>
          )}
          {!filtered.length ? (
            <div className="empty">
              {loading.length
                ? 'Checking open orders…'
                : loaded
                  ? 'No pending items match these filters.'
                  : 'Order data unavailable.'}
            </div>
          ) : (
            <div className="scroll">
              <table className="screen" style={{ minWidth: Math.max(880, 500 + cols.length * 78) }}>
                <thead>
                  <tr>
                    <th className="name">Product &amp; variant</th>
                    <th className="pending">Pending</th>
                    {cols.map((d) => (
                      <th key={d}>
                        {focus ? (
                          d
                        ) : (
                          <button
                            className={'daybtn ' + (late(d) ? 'late' : d === today ? 'current' : '')}
                            onClick={() => setDay(d)}
                          >
                            {dateLabel(d)}
                          </button>
                        )}
                      </th>
                    ))}
                    <th className="startcol">{category === 'Pick & pack' ? 'To pick' : 'To start'}</th>
                    <th className="chev" />
                  </tr>
                </thead>
                <tbody>
                  {families.map((f) => {
                    const subset = by(f);
                    if (!subset.length) return null;
                    const pick = f === 'Pick & pack',
                      check = f === 'Review';
                    return (
                      <Fragment key={f}>
                        <tr className="group">
                          <th className="name">
                            <strong>{f}</strong>
                            {f === 'Box Buddy' && <span>clips</span>}
                          </th>
                          <th>{sum(subset)}</th>
                          {tallies(subset).map((n, i) => (
                            <th key={i}>{focus && i > 1 && (pick || check) ? '' : n}</th>
                          ))}
                          <th className="net">{check ? 'Hold' : (pick ? 'Pick ' : '') + sum(subset, 'start')}</th>
                          <th />
                        </tr>
                        {groups
                          .filter((rs) => rs[0].family === f)
                          .map((rs) => {
                            const r = rs[0],
                              qty = sum(rs),
                              start = sum(rs, 'start'),
                              counts = tallies(rs);
                            return (
                              <tr
                                key={r.product}
                                className="data"
                                style={{ '--ncols': Math.min(cols.length, 6) } as CSSProperties}
                                onClick={() => select(r.product)}
                              >
                                <td className="name">
                                  <button className="item">
                                    <Photo src={rs.find((x) => x.line.image)?.line.image} />
                                    <span>
                                      <b>{r.name}</b>
                                      <span className="sub">
                                        <Variant item={r} />
                                        {measure(rs) ? ' · ' + measure(rs) : ''}
                                      </span>
                                    </span>
                                  </button>
                                </td>
                                <td className="total">{qty}</td>
                                {counts.map((n, i) => (
                                  <td key={i} data-daylabel={focus ? cols[i] : dateLabel(cols[i])}>
                                    {focus ? (
                                      i > 1 && (pick || check) ? (
                                        'N/A'
                                      ) : (
                                        n
                                      )
                                    ) : n ? (
                                      <span
                                        className={'cell ' + (late(cols[i]) ? 'late' : '')}
                                        style={{ '--a': 0.12 + (0.52 * n) / Math.max(...counts) } as CSSProperties}
                                      >
                                        {n}
                                      </span>
                                    ) : (
                                      <span className="zero">·</span>
                                    )}
                                  </td>
                                ))}
                                <td>
                                  {check ? (
                                    <span className="late">Review</span>
                                  ) : pick ? (
                                    <span className="done">Pick {qty}</span>
                                  ) : start ? (
                                    <>
                                      <div className="startnum">{start}</div>
                                      <div className="track">
                                        <i style={{ width: (start / qty) * 100 + '%' }} />
                                      </div>
                                    </>
                                  ) : (
                                    <span className="done">{sum(rs, 'printing') ? 'Printing' : 'Ready'}</span>
                                  )}
                                </td>
                                <td className="chev">
                                  <Icon name="detail" />
                                </td>
                              </tr>
                            );
                          })}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div className="foot">
            <span>Choose a date to focus on one day. Select a product to see orders and update progress.</span>
            <span id="legend">
              <i />
              <i />
              <i /> Higher demand
            </span>
          </div>
        </section>
        <p className="fine">
          Eastern time ·{' '}
          {at
            ? 'Checked ' + new Date(at).toLocaleTimeString('en-US', { timeZone: 'America/New_York' })
            : 'Checking stores'}{' '}
          · Progress stays in this browser. Review lines are excluded from print totals.
        </p>
        {detail && <Detail rows={detail} close={() => select('')} />}
        <section className="paper">
          <h1>Production sheet · {scopeName}</h1>
          <p>
            {dateLabel(today, true)} · {category} · {basisLabel} · {focus ? dateLabel(day, true) : 'All days'}{' '}
            {q ? ' · Filter ' + q : ''} · {orderCount(filtered)} orders
          </p>
          {warnings.length > 0 && (
            <p>
              <b>Partial results.</b> {warnings.join(' ')}
            </p>
          )}
          {families.map((f) => {
            if (!by(f).length) return null;
            const printing = f !== 'Pick & pack' && f !== 'Review';
            return (
              <table key={f}>
                <thead>
                  <tr>
                    <th>Done</th>
                    <th>
                      {f}
                      {f === 'Box Buddy' ? ' (clips)' : ''}
                    </th>
                    <th>{basisLabel}</th>
                    <th>Orders</th>
                    <th>Qty</th>
                    {printing && (
                      <>
                        <th>Ready</th>
                        <th>Printing</th>
                      </>
                    )}
                    <th>{printing ? 'Start' : f === 'Review' ? 'Hold' : 'Pick'}</th>
                  </tr>
                </thead>
                <tbody>
                  {dates.flatMap((d) =>
                    batches(by(f).filter((r) => r[basis] === d)).map((rs) => (
                      <tr key={rs[0].product + d}>
                        <td>
                          <i />
                        </td>
                        <td>
                          {rs[0].name} · {rs[0].variant} {measure(rs)}
                        </td>
                        <td>
                          {dateLabel(d)} {late(d) ? 'LATE' : ''}
                        </td>
                        <td>
                          {[
                            ...new Set(
                              rs.map(
                                (r) =>
                                  (r.order.rush ? 'RUSH ' : '') + channels[r.order.channel] + ' ' + r.order.name,
                              ),
                            ),
                          ].join(', ')}
                        </td>
                        <td>{sum(rs)}</td>
                        {printing && (
                          <>
                            <td>{sum(rs, 'ready')}</td>
                            <td>{sum(rs, 'printing')}</td>
                          </>
                        )}
                        <td>
                          <b>{f === 'Review' ? 'Check' : sum(rs, 'start')}</b>
                        </td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            );
          })}
        </section>
      </main>
    </div>
  );
}
