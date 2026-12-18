import { decodeXml } from './ebay';
import { xmlEscape } from './ebay-price';

export const PURCHASE_COMMENT = 'Thank you! I appreciate it.';
export const FIVE_STAR_DETAILS = ['Communication', 'ItemAsDescribed', 'ShippingAndHandlingCharges', 'ShippingTime'] as const;
export const BUYER_FEEDBACK_COMMENT = 'Thank you for your purchase! We appreciate your business.';
export const FEEDBACK_PAGE_SIZE = 100;
export const FEEDBACK_MAX_PAGES = 50;
export type FeedbackLine = { orderLineId: string; buyer: string; title: string };

export function tag(xml: string, name: string) {
  return xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? '';
}

const header = (name: string) => `<?xml version="1.0" encoding="utf-8"?><${name}Request xmlns="urn:ebay:apis:eBLBaseComponents">`;
const validOrderLine = /^\d{1,19}-\d{1,19}$/;
const validBuyer = /^[^\s<>*\u0000-\u001F\u007F]{1,100}$/u;

export function awaitingFeedbackXml(page: number) {
  return `${header('GetItemsAwaitingFeedback')}<Pagination><EntriesPerPage>${FEEDBACK_PAGE_SIZE}</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination><Sort>EndTimeDescending</Sort></GetItemsAwaitingFeedbackRequest>`;
}

export function parseAwaitingFeedback(xml: string, seller: string, purchase = false) {
  if (!/<GetItemsAwaitingFeedbackResponse(?:\s|>)/.test(xml)) throw new Error('Unexpected eBay feedback feed response');
  const result = tag(xml, 'ItemsAwaitingFeedback');
  const totalPages = tag(tag(result, 'PaginationResult'), 'TotalNumberOfPages');
  if (!/^\d{1,5}$/.test(totalPages)) throw new Error('eBay did not report feedback feed pagination');
  const lines: FeedbackLine[] = [];
  const alreadyLeft: FeedbackLine[] = [];
  let excluded = 0;
  for (const [, row] of tag(result, 'TransactionArray').matchAll(/<Transaction(?:\s[^>]*)?>([\s\S]*?)<\/Transaction>/g)) {
    const item = tag(row, 'Item');
    const buyer = decodeXml(tag(purchase ? tag(item, 'Seller') : tag(row, 'Buyer'), 'UserID'));
    const orderLineId = tag(row, 'OrderLineItemID');
    // eBay returns Item.Seller when the current account was the buyer. Never send in that direction.
    if (purchase === /<Buyer(?:[\s/>])/.test(row) || (!purchase && /<Seller(?:[\s/>])/.test(item)) || !validBuyer.test(buyer) || buyer.toLowerCase() === seller.toLowerCase()
      || !validOrderLine.test(orderLineId) || orderLineId !== `${tag(item, 'ItemID')}-${tag(row, 'TransactionID')}`) {
      excluded++;
      continue;
    }
    const line = { orderLineId, buyer, title: decodeXml(tag(item, 'Title')).slice(0, 160) };
    if (/<FeedbackLeft(?:[\s/>])/.test(row)) alreadyLeft.push(line);
    else lines.push(line);
  }
  return { totalPages: Number(totalPages), lines, alreadyLeft, excluded };
}

export function completeSaleFeedbackXml(line: FeedbackLine) {
  if (!validOrderLine.test(line.orderLineId) || !validBuyer.test(line.buyer)) throw new Error('Invalid eBay feedback target');
  const [itemId, transactionId] = line.orderLineId.split('-');
  // Official sample "Leave Feedback" does not include any payment, shipment or order-status fields.
  return `${header('CompleteSale')}<FeedbackInfo><CommentText>${xmlEscape(BUYER_FEEDBACK_COMMENT)}</CommentText><CommentType>Positive</CommentType><TargetUser>${xmlEscape(line.buyer)}</TargetUser></FeedbackInfo><ItemID>${itemId}</ItemID><TransactionID>${transactionId}</TransactionID></CompleteSaleRequest>`;
}

export function feedbackTransactionXml(orderLineId: string, purchase = false) {
  if (!validOrderLine.test(orderLineId)) throw new Error('Invalid eBay order line ID');
  const [itemId, transactionId] = orderLineId.split('-');
  const fields = [
    'Item.ItemID', 'Item.Seller.UserID', 'TransactionArray.Transaction.CreatedDate',
    'TransactionArray.Transaction.OrderLineItemID', 'TransactionArray.Transaction.TransactionID',
    'TransactionArray.Transaction.Buyer.UserID', 'TransactionArray.Transaction.PaidTime',
    'TransactionArray.Transaction.Status.CompleteStatus',
  ];
  if (purchase) fields.push('TransactionArray.Transaction.ShippingServiceSelected.ShippingPackageInfo', 'TransactionArray.Transaction.ShippingDetails.ShippingServiceOptions.ShippingPackageInfo', 'TransactionArray.Transaction.Status.InquiryStatus', 'TransactionArray.Transaction.Status.ReturnStatus', 'TransactionArray.Transaction.Status.CancelStatus', 'TransactionArray.Transaction.Status.DigitalStatus');
  return `${header('GetItemTransactions')}${fields.map(field => `<OutputSelector>${field}</OutputSelector>`).join('')}<ItemID>${itemId}</ItemID><TransactionID>${transactionId}</TransactionID></GetItemTransactionsRequest>`;
}

export function feedbackTransactionEligibility(xml: string, line: FeedbackLine, seller: string, now = Date.now(), sellerId = seller, purchase?: { shipping: boolean }) {
  const [itemId, transactionId] = line.orderLineId.split('-');
  const item = tag(xml, 'Item');
  const sellerNames = new Set([seller.toLowerCase(), sellerId.toLowerCase()]);
  const itemSeller = decodeXml(tag(tag(item, 'Seller'), 'UserID'));
  const rows = [...tag(xml, 'TransactionArray').matchAll(/<Transaction(?:\s[^>]*)?>([\s\S]*?)<\/Transaction>/g)].map(m => m[1]);
  const tx = rows.length === 1 ? rows[0] : '';
  if (!/<GetItemTransactionsResponse(?:\s|>)/.test(xml) || tag(item, 'ItemID') !== itemId
    || (purchase ? itemSeller.toLowerCase() !== line.buyer.toLowerCase() : Boolean(itemSeller && !sellerNames.has(itemSeller.toLowerCase())))
    || tag(tx, 'TransactionID') !== transactionId || tag(tx, 'OrderLineItemID') !== line.orderLineId
    || !((purchase ? sellerNames : new Set([line.buyer.toLowerCase()])).has(decodeXml(tag(tag(tx, 'Buyer'), 'UserID')).toLowerCase()))) {
    throw new Error('eBay transaction lookup did not confirm this exact seller-to-buyer order line');
  }
  const created = Date.parse(tag(tx, 'CreatedDate'));
  if (!Number.isFinite(created) || created > now) return 'eBay did not confirm a valid transaction creation date';
  if (now - created >= 60 * 24 * 60 * 60 * 1000) return 'Outside eBay’s 60-day feedback window';
  const paid = Date.parse(tag(tx, 'PaidTime'));
  if (!Number.isFinite(paid) || paid > now || tag(tag(tx, 'Status'), 'CompleteStatus') !== 'Complete') {
    return 'eBay did not confirm paid and completed checkout';
  }
  if (purchase) {
    const status = tag(tx, 'Status');
    for (const [field, clear] of [['InquiryStatus', 'NotApplicable'], ['ReturnStatus', 'NotApplicable'], ['CancelStatus', 'NotApplicable']]) {
      const value = tag(status, field);
      if (value && value !== clear && !/^(Invalid|None|Unknown|No[A-Z][A-Za-z]+)$/.test(value)) return 'eBay reports a cancellation, return, or inquiry';
    }
    const packages = [...tx.matchAll(/<ShippingPackageInfo(?:\s[^>]*)?>([\s\S]*?)<\/ShippingPackageInfo>/g)].map(m => m[1]);
    const shipped = packages.length > 0 && packages.every(pkg => {
      const delivered = Date.parse(tag(pkg, 'ActualDeliveryTime'));
      return Number.isFinite(delivered) && delivered <= now;
    });
    if (!shipped) return 'eBay has not confirmed delivery';
    purchase.shipping = true;
  }
  return null;
}

export function feedbackReadbackXml(orderLineId: string) {
  if (!validOrderLine.test(orderLineId)) throw new Error('Invalid eBay order line ID');
  const [itemId, transactionId] = orderLineId.split('-');
  return `${header('GetFeedback')}<DetailLevel>ReturnAll</DetailLevel><ItemID>${itemId}</ItemID><TransactionID>${transactionId}</TransactionID></GetFeedbackRequest>`;
}

export function buyerFeedbackReadback(xml: string, orderLineId: string, sellerNames: string[], purchase = false) {
  if (!/<GetFeedbackResponse(?:\s|>)/.test(xml)) throw new Error('Unexpected eBay feedback readback');
  const knownSellers = new Set(sellerNames.map(name => name.toLowerCase()));
  const lines = [...tag(xml, 'FeedbackDetailArray').matchAll(/<FeedbackDetail(?:\s[^>]*)?>([\s\S]*?)<\/FeedbackDetail>/g)].map(m => m[1]);
  const sellerEntries = lines.filter(detail => tag(detail, 'OrderLineItemID') === orderLineId
    && tag(detail, 'Role') === (purchase ? 'Seller' : 'Buyer')
    && knownSellers.has(decodeXml(tag(detail, 'CommentingUser')).toLowerCase())
    && tag(detail, 'CommentType') === 'Positive'
    && /^\d{1,24}$/.test(tag(detail, 'FeedbackID')));
  if (sellerEntries.length !== 1) return null;
  return { feedbackId: tag(sellerEntries[0], 'FeedbackID'),
    matchesComment: decodeXml(tag(sellerEntries[0], 'CommentText')) === (purchase ? PURCHASE_COMMENT : BUYER_FEEDBACK_COMMENT) };
}

export function purchaseFeedbackXml(line: FeedbackLine, shipping: boolean) {
  if (!validOrderLine.test(line.orderLineId) || !validBuyer.test(line.buyer)) throw new Error('Invalid eBay feedback target');
  const [itemId, transactionId] = line.orderLineId.split('-');
  const ratings = FIVE_STAR_DETAILS.filter((detail, index) => shipping || index < 2)
    .map(detail => `<ItemRatingDetails><Rating>5</Rating><RatingDetail>${detail}</RatingDetail></ItemRatingDetails>`).join('');
  return `${header('LeaveFeedback')}<CommentText>${xmlEscape(PURCHASE_COMMENT)}</CommentText><CommentType>Positive</CommentType><ItemID>${itemId}</ItemID><SellerItemRatingDetailArray>${ratings}</SellerItemRatingDetailArray><TargetUser>${xmlEscape(line.buyer)}</TargetUser><TransactionID>${transactionId}</TransactionID></LeaveFeedbackRequest>`;
}
