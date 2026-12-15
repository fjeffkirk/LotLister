import { revalidatePath, revalidateTag } from "next/cache";
import { invalidateDashboardCache } from "../dashboard-cache";

/** Invalidate cached figures and every app route after Shopify data changes. */
export function revalidateAppData() {
  invalidateDashboardCache("shopify:");
  invalidateDashboardCache("etsy:");
  invalidateDashboardCache("ops:");
  revalidateTag("dashboard");
  revalidatePath("/", "layout");
  revalidatePath("/lots");
  revalidatePath("/ops/inventory");
  revalidatePath("/ops/orders");
  revalidatePath("/settings");
}

/** Bust KPI cache only — do not rebuild the current page (that hangs Save on Settings). */
export function revalidateDashboardFigures() {
  invalidateDashboardCache("shopify:");
  invalidateDashboardCache("etsy:");
  revalidateTag("dashboard");
}
