import { decodeXml } from './ebay';
import { xmlEscape } from './ebay-price';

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
  return `${header('GetItemsAwaitingFeedback')}<Pagination><EntriesPerPage>${FEEDBACK_PAGE_SIZE}</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination><Sort>EndTime</Sort></GetItemsAwaitingFeedbackRequest>`;
}

export function parseAwaitingFeedback(xml: string, seller: string) {
  if (!/<GetItemsAwaitingFeedbackResponse(?:\s|>)/.test(xml)) throw new Error('Unexpected eBay feedback feed response');
  const result = tag(xml, 'ItemsAwaitingFeedback');
  const totalPages = tag(tag(result, 'PaginationResult'), 'TotalNumberOfPages');
  if (!/^\d{1,5}$/.test(totalPages)) throw new Error('eBay did not report feedback feed pagination');
  const lines: FeedbackLine[] = [];
  let excluded = 0;
  for (const [, row] of tag(result, 'TransactionArray').matchAll(/<Transaction(?:\s[^>]*)?>([\s\S]*?)<\/Transaction>/g)) {
    const buyer = decodeXml(tag(tag(row, 'Buyer'), 'UserID'));
    const item = tag(row, 'Item');
    const orderLineId = tag(row, 'OrderLineItemID');
    // eBay returns Item.Seller when the current account was the buyer. Never send in that direction.
    if (/<Seller(?:[\s/>])/.test(item) || !validBuyer.test(buyer) || buyer.toLowerCase() === seller.toLowerCase()
      || !validOrderLine.test(orderLineId) || orderLineId !== `${tag(item, 'ItemID')}-${tag(row, 'TransactionID')}`) {
      excluded++;
      continue;
    }
    lines.push({ orderLineId, buyer, title: decodeXml(tag(item, 'Title')).slice(0, 160) });
  }
  return { totalPages: Number(totalPages), lines, excluded };
}

export function leaveBuyerFeedbackXml(line: FeedbackLine) {
  if (!validOrderLine.test(line.orderLineId) || !validBuyer.test(line.buyer)) throw new Error('Invalid eBay feedback target');
  return `${header('LeaveFeedback')}<CommentText>${xmlEscape(BUYER_FEEDBACK_COMMENT)}</CommentText><CommentType>Positive</CommentType><OrderLineItemID>${line.orderLineId}</OrderLineItemID><TargetUser>${xmlEscape(line.buyer)}</TargetUser></LeaveFeedbackRequest>`;
}

export function confirmedFeedbackId(xml: string) {
  const feedbackId = tag(xml, 'FeedbackID');
  if (!/<LeaveFeedbackResponse(?:\s|>)/.test(xml) || !/^\d{1,24}$/.test(feedbackId)) {
    throw new Error('eBay did not return a valid feedback receipt');
  }
  return feedbackId;
}
