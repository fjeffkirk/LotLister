export const DASHBOARD_RANGES = [7, 30, 90] as const;
export type DashboardRange = (typeof DASHBOARD_RANGES)[number];

export type DashboardSection<T> =
  | { status: 'ok'; data: T }
  | { status: 'reconnect'; message: string }
  | { status: 'error'; message: string };

export interface SalesSummary {
  /** Item + shipping, before tax — the amount eBay charges final value fees on. */
  gross: number;
  /** gross minus eBay marketplace fees, promoted-listing ad cost, and refunds. */
  net: number;
  /** Merchandise less margin-estimated cost, marketplace fees, refunds and known ads. */
  estimatedProfit?: number;
  itemCost?: number;
  defaultCostLines?: number;
  productSales?: number;
  cardSales?: number;
  unclassifiedSales?: number;
  excludedGrossSales?: number;
  productFees?: number;
  productAdFees?: number | null;
  dailyCardSales?: number[];
  fees: number;
  /** Promoted listing charges in this range. Null when eBay did not return the finances ledger. */
  adFees: number | null;
  refunds: number;
  orders: number;
  units: number;
  avgItemPrice: number;
  /** Gross per local calendar day, oldest first. */
  daily: number[];
  dailyOrders?: number[];
  dailyUnits?: number[];
  dailyProfit?: number[];
}

export interface PlayerStat {
  name: string;
  units: number;
  revenue: number;
}

export interface RangeStats {
  summary: SalesSummary;
  players: PlayerStat[];
  unidentifiedUnits: number;
}

export interface RecentSale {
  itemId: string | null;
  title: string;
  price: number;
  quantity: number;
  soldAt: string;
  player: string | null;
}

export interface SalesData {
  ranges: Record<`${DashboardRange}`, RangeStats>;
  /** Stats for the range currently selected on the dashboard, including Today, Yesterday, and custom. */
  focus?: RangeStats;
  /** The matching stretch immediately before `focus`, used for the percent change. */
  prior?: { daily?: number[]; dailyOrders?: number[]; dailyUnits?: number[]; dailyProfit?: number[]; gross: number; net: number; estimatedProfit?: number; cardSales?: number; dailyCardSales?: number[]; orders: number; units: number };
  recent: RecentSale[];
  /** Sold listings whose player name has not been looked up yet (picked up on a later load). */
  pendingLookups: number;
}

export interface ShippingData {
  orders: number;
  units: number;
  overdue: number;
  nextShipBy: string | null;
}

export interface ListingsData {
  count: number;
  value: number;
  watchers: number;
  scheduled: number;
}

export type DashboardChannel = 'all' | 'ebay' | 'shopify' | 'etsy';

export interface PeriodChange {
  pct: number;
  /** "none" means the previous period had nothing to compare. */
  direction: 'up' | 'down' | 'flat' | 'none';
}

export interface ShopifyRangeStats {
  revenue: number;
  net: number;
  adSpend: number;
  orders: number;
  units: number;
  aov: number;
  shipping: number;
  /** Item cost from the LotLister margin on each product. */
  itemCost: number;
  /** Postage we pay on qualifying free-shipping orders. */
  postage: number;
  daily: number[];
  dailyOrders?: number[];
  dailyUnits?: number[];
  dailyProfit?: number[];
  /** The matching stretch immediately before this range. */
  prior?: { daily?: number[]; dailyOrders?: number[]; dailyUnits?: number[]; dailyProfit?: number[]; revenue: number; net: number; orders: number; units: number };
  change: {
    revenue: PeriodChange;
    net: PeriodChange;
    orders: PeriodChange;
    units: PeriodChange;
  };
}

export interface ShopifyProductStat {
  name: string;
  units: number;
  revenue: number;
}

export interface ShopifyRecentOrder {
  id: string;
  name: string;
  customer: string | null;
  total: number;
  soldAt: string;
  href: string | null;
}

export interface AdBudgetEntry {
  date: string;
  amount: number;
}

export interface ShopifyData {
  state: 'ok' | 'not_configured';
  shop: string | null;
  lastSync: string | null;
  ranges: Record<`${DashboardRange}`, ShopifyRangeStats>;
  focus?: ShopifyRangeStats;
  /** Daily ad budget that carries forward to today. Null when none has been saved. */
  dailyBudget: number | null;
  adEntries: AdBudgetEntry[];
  unfulfilled: number;
  overdue: number;
  lowStock: number;
  products: Record<`${DashboardRange}`, ShopifyProductStat[]>;
  focusProducts?: ShopifyProductStat[];
  recent: ShopifyRecentOrder[];
}

export interface EtsyRecentSale {
  id: string;
  title: string;
  total: number;
  soldAt: string;
  href: string;
}

export interface EtsyData {
  dailyWithShipping?: number[];
  state: 'ok' | 'not_connected';
  shop: string | null;
  /** Item sales, before shipping and tax. */
  revenue: number;
  shipping: number;
  itemCost: number;
  /** Margin actually used on these item sales. Null when the shop is not connected. */
  marginPercent: number | null;
  /** Product overrides, the settings default, or a mix of both. */
  marginSource: 'product' | 'default' | 'mixed' | null;
  /** Merchandise less estimated product cost, shop-wide ads, known platform fees and estimated postage. */
  profit: number | null;
  productProfit?: number;
  productSales?: number;
  cardSales?: number;
  unclassifiedSales?: number;
  productAdSpend?: number | null;
  productPlatformFees?: number | null;
  dailyCardSales?: number[];
  platformFees?: number | null;
  postage?: number;
  /** Etsy Ads and Offsite Ads in this range. Null when the ledger did not load. */
  fees: number | null;
  orders: number;
  units: number;
  unshipped: number;
  daily: number[];
  dailyOrders?: number[];
  dailyUnits?: number[];
  dailyProfit?: number[];
  prior?: { daily?: number[]; dailyOrders?: number[]; dailyUnits?: number[]; dailyProfit?: number[]; dailyCardSales?: number[]; cardSales?: number; shipping?: number; revenue: number; profit: number | null; orders: number; units: number };
  recent: EtsyRecentSale[];
}

export interface DashboardData {
  spend?: {shop:Record<string,number>|null;estimate:{name:string;value:number}[]|null}|null;
  state: 'ok' | 'not_configured' | 'not_connected';
  account: string | null;
  fetchedAt: string;
  sales: DashboardSection<SalesData>;
  shipping: DashboardSection<ShippingData>;
  listings: DashboardSection<ListingsData>;
  shopify?: DashboardSection<ShopifyData>;
  etsy?: DashboardSection<EtsyData>;
}
