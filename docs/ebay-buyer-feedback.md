# eBay buyer feedback, manual only

Open **Settings → eBay → eBay buyer feedback**, click **Preview buyer feedback**,
verify the seller and fixed comment, and click **Post positive feedback** only
when authorized. No automation or timer is configured. eBay's seller-to-buyer
feedback is Positive; it does not support detailed star ratings for the buyer.

MCP: call `ebay_buyer_feedback_preview` with `{}`. After a manual request to post,
pass the returned `previewId` and `sellerApproved: true` to
`ebay_buyer_feedback_apply` (existing `lotlister.listings` write scope). The
initial `offset` can be omitted. Continue the same manual batch only with the
returned `nextOffset`, until it is null. The preview expires after two hours.
Do not repeat or schedule the batch. The website can be used without refreshing
the MCP connector.

Eligibility comes from eBay's GetItemsAwaitingFeedback feed, filtered to
seller-to-buyer order lines. LotLister checks token identity and verifies that
each exact line and buyer remain eligible before writing, including the eBay
transaction creation date and 60-day limit. The batch stops when eBay cannot
confirm a write or verify the transaction lookup. Only exact seller-authored eBay feedback readback with a FeedbackID counts as posted. The write uses CompleteSale with FeedbackInfo only; it never sends payment, shipment or tracking fields. A line with an ambiguous write stays on hold
rather than risking a duplicate; verify that line manually in eBay Seller Hub.
