# Live eBay Best Offer controls (MCP)

These tools use the seller's existing LotLister eBay connection. They do not change
listing defaults or draft settings.

1. Call `ebay_best_offer_preview` with `{"action":"disable","underPrice":20}` or
   `{"action":"minimum","underPrice":20,"minimum":8}`. The numbers are examples;
   confirm the seller's actual threshold. eBay automatically declines offers
   **below** the minimum, not offers exactly at the minimum. The list-price ceiling
   is exclusive.
2. Scan every page with the returned cursor, keeping the same inputs. A page
   with eligible changes has a preview ID that expires in two hours. Summarize
   the exact proposed changes and skipped items for review before applying.
3. After the seller approves the preview, call `ebay_best_offer_apply` with
   that page's `previewId` and `sellerApproved: true`. The tool processes up to
   eight revisions per call and reports verified, skipped, failed or unverified.
   Continue while pending work progresses. Do not count an unverified write
   as a success or blindly retry it; first read a new preview.

The current implementation supports confirmed US/USD fixed-price card singles
in eBay categories 261328, 183454 and 183050 without variations. It verifies
ownership through GetItem, rechecks the listing before any revision and reads
back the result. Existing auto-accept settings are not edited. Minimum mode
does not turn Best Offer on for listings where it is off. Listings eBay does
not allow Trading API to revise are reported, not rewritten with a different
API. No price, shipping, listing state, or publication fields are sent.

Apply requires the existing `lotlister.prices` scope. After merging and deploying,
refresh the connector tool list. Use a read-only preview first. A production
revision should be made only on an explicitly approved listing or batch.

To preview both rules in one scan, use
`{"action":"cardPolicy","underPrice":20,"percentBelowPrice":20}`. This switches
offers off below $20 and calculates the minimum at or above $20 (rounded up to
the next cent if needed). Add `"enableOffers":true` only if the seller wants
offers enabled on eligible listings where they were off. eBay listings with a
conflicting auto-accept value are flagged rather than having that value edited.
