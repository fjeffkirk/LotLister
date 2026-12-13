import { readFile, rename, writeFile } from 'node:fs/promises';
import { comparison, differences } from '../lib/ad-performance/compare';
import { connectedShop, shopReport } from '../lib/ad-performance/shopify';
import { getXAccess } from '../lib/ad-performance/grant';
import { xReport } from '../lib/ad-performance/x';
import { metaReport } from '../lib/ad-performance/meta';
import { feeds, type Feed } from '../lib/ad-performance/report';
import { ReportError } from '../lib/ad-performance/http';
import prisma from '../lib/prisma';

// One-time, private preflight. No writes to report tables or external accounts.
// Never consume a refresh token being used by an active installation.
async function main() {
  const reference = comparison(JSON.parse(await readFile('.ads-dashboard.local', 'utf8')));
  const { days } = reference;
  const shop = await connectedShop();
  const account = {
    x: process.env.X_ADS_ACCOUNT_ID?.trim() || '',
    meta: process.env.META_AD_ACCOUNT_ID?.trim().replace(/^act_/, '') || '',
    shop: shop?.shop || '',
    net: shop?.shop || '',
  };
  const load = async (source: Feed) => {
    if (!account[source]) throw new ReportError('config');
    if (source === 'meta') return metaReport(days, account.meta, process.env.META_ADS_READ_TOKEN);
    if (source === 'x') {
      const file = '.ads-grant.local';
      const token = await getXAccess((await readFile(file, 'utf8')).trim(), async (next) => {
        await writeFile(file + '.tmp', next, { mode: 0o600, flag: 'wx' });
        await rename(file + '.tmp', file);
      });
      return xReport(days, account.x, token);
    }
    return shopReport(source, days, shop);
  };
  console.log('Checking ' + days.join(', '));
  for (const source of feeds) {
    try {
      const snapshot = await load(source);
      const problems = differences(reference, source, account[source], snapshot);
      if (!problems.length) {
        console.log(source + ' matched.');
        continue;
      }
      console.error(source + ' mismatch', problems);
    } catch (error) {
      console.error(
        source + ' comparison unavailable',
        error instanceof ReportError ? error.code : 'check authorization and connection',
      );
    }
    process.exitCode = 1;
  }
}
main()
  .catch(() => {
    console.error('Preflight blocked. Supply private dashboard readings for the same three completed days.');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
