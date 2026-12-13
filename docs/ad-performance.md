# Ad Performance

The Analytics link at `/ads` is a read-only report for one store. `GET /api/ad-performance` requires a live LotLister session for `AD_REPORT_OWNER` (prefer the immutable account ID). A single entry in `EBAY_ALLOWED_USERS` is the fallback. With multiple entries, configure the owner explicitly. No ad API keys, campaign edits, exports, budget updates or sync triggers are available from this page.

## Comparing ads

The tab opens to **By ad**. X uses Ads API daily `PROMOTED_TWEET` statistics joined to promoted posts, line items and campaigns. A post used in two ad groups has two distinct promoted IDs. The optional title lookup uses the Ads API. If the title is unavailable the row still links to the original post ID. Meta uses Marketing API Insights at `level=ad` with the ad ID, ad set and campaign. ShopifyQL `shop_campaign_insights` supplies campaigns only.

Filter by platform and search by name or ID. Sort by spend, purchases, attributed sales, CPA or ROAS. Select an ad for its daily figures. Repeated names remain separate. The platform and store totals always use the campaign queries. The tab flags incomplete coverage when daily ad spend fails to match the campaign figures or a date is absent. Failed ad requests leave the campaign results available and schedule a retry. The app never splits a campaign budget between ads to estimate delivery.

## Connect reporting

Store credentials in the service's secret settings. Do not put merchant data, OAuth responses or screenshots in the repository. Use an isolated local environment for the preflight. Keep production on its existing version until the comparison passes.

1. **Shopify.** Keep the existing app, domain, callback and fulfillment scopes. Add `read_reports` to the Shopify app configuration and request it at reauthorization. Recheck the installed app's scopes. The code also appends this scope to a custom `SHOPIFY_SCOPES` on subsequent authorizations. The reporting client uses the existing offline connection from `resolveShopifyConfig`. It checks the actual grant before querying Admin API 2026-10. The existing order client is unchanged.
2. **X.** Obtain [Ads API Standard Access](https://docs.x.com/forms/ads-api-access) for the developer app. Conversion Only lacks analytics. Use a confidential OAuth 2.0 client and a user with the Campaign analyst role. Register `http://127.0.0.1:48371/callback` as a loopback callback. Set `X_ADS_ACCOUNT_ID`, `X_ADS_CLIENT_ID` and `X_ADS_CLIENT_SECRET`. On a trusted workstation, run `npm run ads:connect-x` and open the printed URL locally. Approve only `ads.read` and `offline.access`. The helper validates state, uses PKCE and writes a private encrypted `.ads-grant.local`. A broader grant fails. No legacy token exchange or campaign write permissions are needed by this code.
3. **Meta.** In the owning business portfolio, use a Marketing API app and a dedicated employee system user. Assign only **View performance** on the specified ad account and access to the app needed to issue its token. Generate an `ads_read` token. Set `META_AD_ACCOUNT_ID` and `META_ADS_READ_TOKEN`. Use a non-expiring system-user token if available or rotate before expiry. Keep the Conversions API integration separate.

## Required pre-deployment comparison

Run `npm ci` and use a secure environment with the above inputs and access to the existing Shopify configuration. Database access for preflight can be read-only. The preflight needs no new tables. Start with the same three consecutive completed dates in each dashboard. Use all delivered campaigns, the native account time zones and USD. Check for paused campaigns that delivered during the period. Use the X **Web conversions** preset and Meta **Purchases** and **Purchases conversion value** with native attribution. For X and Meta, also check the Ads view for those same dates and include delivered ads that are now paused or deleted. Check Shop Campaigns in Shopify Analytics, plus storewide **Net sales by day** without a channel filter.

Record independent dashboard readings in the local, ignored `.ads-dashboard.local` JSON file. This is a one-time release check. No dashboard readings are imported into the production app. Use the following shape for each of `x`, `meta` and `shop`, with three date keys per account. The Shop account key is its myshopify.com domain. Match campaign IDs (Shop campaign handles, X API entity IDs and Meta campaign IDs). X Ads Manager may display a decimal ID where the API uses base 36. Confirm the matching name before using it. Include the daily `ads` map for X and Meta only. Key it by the promoted entity ID on X and by the ad ID on Meta. The `campaignId` must match the parent in the dashboard. Use null for explicitly blank ad conversion metrics and undefined ratios. Spend is required.

```json
{
  "account": "example",
  "zone": "America/New_York",
  "days": {
    "2026-01-01": {
      "spend": 10, "purchases": 2, "sales": 40, "cpa": 5, "roas": 4,
      "campaigns": {
        "campaign-id": {"spend": 10, "purchases": 2, "sales": 40, "cpa": 5, "roas": 4}
      },
      "ads": {
        "ad-1": {"campaignId": "campaign-id", "spend": 6, "purchases": 1, "sales": 30, "cpa": 6, "roas": 5},
        "ad-2": {"campaignId": "campaign-id", "spend": 4, "purchases": 1, "sales": 10, "cpa": 4, "roas": 2.5}
      }
    }
  }
}
```

The top-level object contains those three account objects plus `net`, a map from the same three dates to numeric net sales. Record CPA and ROAS to two decimals, using `null` for undefined ratios. Do not translate blank or unavailable figures to zero. Investigate missing figures or use a different common completed period with complete data for all three sources. For a dashboard without a purchase-specific CPA, divide spend by purchases. Shop customer acquisition cost can differ.

Run `npm run ads:verify`. It queries the same adapters used in production and exits nonzero for missing input, wrong dates, inaccessible feeds, extra or missing campaigns or ads, incorrect parent campaigns, missing required metrics or differences at displayed precision. Check mismatches against attribution windows, time zones, purchase definitions, sale amount units and late adjustments. Resolve discrepancies and repeat before merging. Do not use API outputs as comparison inputs.

After it passes, move the latest ciphertext in `.ads-grant.local` into `X_ADS_GRANT` with the same client, secret and account. Do not reuse a live refresh token in local tests. The service stores rotated tokens encrypted in Postgres. To reauthorize, generate a fresh grant and replace the initial secret. Avoid logging the file or credentials. Apply the additive migration via the normal startup command and verify all four sync times after release.

## Operations and data semantics

- The existing Node worker checks every ten minutes and on startup. At 6 a.m. Eastern or the first subsequent check, it refreshes the last 30 completed dates to catch revisions. Each source has an independent Postgres lease, an atomic account-specific snapshot and a last success time. Failures retry after one hour or the provider's rate limit, whichever is later. `AD_REPORT_SYNC=off` pauses collection.
- Amounts are kept in millionths of a dollar. X billing is already in micros. Validate the web purchase sale amount against the dashboard before launch. Meta uses one aggregate action type, preferring `omni_purchase`. Shop Campaigns uses order count. Shopify Analytics truncates fractional cents on campaign sales after aggregation. Ratios use raw totals.
- Each daily bucket is a calendar day in the displayed account time zone. Different account zones can span different hours on the same calendar date. The reporting store is configured for America/New_York. Other currencies and open days are refused.
- The store comparison combines only complete, current spend. Shopify net sales is fetched independently from `FROM sales SHOW net_sales`. Missing fields and empty days stay unknown. A platform's missing day suppresses its period totals. Individual campaign summaries show their reported-day coverage. Old snapshots are marked stale after a failure or a missed run. Existing estimates used in profit reports are separate.
- [X access](https://docs.x.com/x-ads-api/getting-started/step-by-step-guide) · [X reporting](https://docs.x.com/x-ads-api/analytics) · [Meta Insights](https://developers.facebook.com/docs/marketing-api/insights/) · [Shop Campaigns](https://shopify.dev/changelog/posts/shop-campaigns-shopifyql) · [ShopifyQL](https://shopify.dev/docs/api/admin-graphql/latest/queries/shopifyqlQuery)
