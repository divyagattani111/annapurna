import type { ConfectioneryRowItem } from "../components/selectors";

export interface LocalBillItemsDraft {
  savedDate: string; // "YYYY-MM-DD" local calendar date
  timestamp: number; // Date.now()
  rowIds: string[];
  rowProducts: Record<string, string>;
  quantities: Record<string, string>;
  hasConfectionery?: boolean;
  confectioneryRows?: ConfectioneryRowItem[];
  discount?: string;
}

export const DIRECT_BILL_LOCAL_DRAFT_KEY = "annapurna_direct_bill_items_draft_v1";
export const RETAIL_BILL_LOCAL_DRAFT_KEY = "annapurna_retail_bill_items_draft_v1";
export const LOCAL_DRAFT_MAX_AGE_MS = 15 * 60 * 1000; // 15 minutes max

/**
 * Returns today's local date as "YYYY-MM-DD" in local time.
 */
export function getLocalTodayDate(): string {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Checks if the draft has any actual products or confectionery items entered.
 */
export function hasActualDraftItems(data: {
  rowProducts?: Record<string, string>;
  quantities?: Record<string, string>;
  confectioneryRows?: ConfectioneryRowItem[];
}): boolean {
  const hasProducts = Object.values(data.rowProducts || {}).some((p) => Boolean(p && p.trim()));
  const hasQuantities = Object.values(data.quantities || {}).some((q) => Boolean(q && q.trim() && q !== "0"));
  const hasConfectionery = Boolean(data.confectioneryRows && data.confectioneryRows.length > 0);
  return hasProducts || hasQuantities || hasConfectionery;
}

/**
 * Saves item draft to localStorage with today's local date.
 * If empty, removes the key.
 */
export function saveLocalBillDraft(
  key: string,
  data: {
    rowIds: string[];
    rowProducts: Record<string, string>;
    quantities: Record<string, string>;
    hasConfectionery?: boolean;
    confectioneryRows?: ConfectioneryRowItem[];
    discount?: string;
  }
): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;

    if (!hasActualDraftItems(data)) {
      window.localStorage.removeItem(key);
      return;
    }

    const payload: LocalBillItemsDraft = {
      savedDate: getLocalTodayDate(),
      timestamp: Date.now(),
      rowIds: data.rowIds,
      rowProducts: data.rowProducts,
      quantities: data.quantities,
      hasConfectionery: data.hasConfectionery,
      confectioneryRows: data.confectioneryRows,
      discount: data.discount,
    };

    window.localStorage.setItem(key, JSON.stringify(payload));
  } catch (err) {
    console.warn("Failed to save local bill draft:", err);
  }
}

/**
 * Loads item draft from localStorage.
 * If the draft is from a previous day (savedDate !== today), it automatically removes it and returns null.
 */
export function loadLocalBillDraft(key: string): LocalBillItemsDraft | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;

    const raw = window.localStorage.getItem(key);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as Partial<LocalBillItemsDraft>;
    const today = getLocalTodayDate();

    // Expire if older than 15 minutes, or if saved on a different calendar day
    const ageMs = Date.now() - (Number(parsed.timestamp) || 0);
    if (ageMs > LOCAL_DRAFT_MAX_AGE_MS || !parsed.savedDate || parsed.savedDate !== today) {
      window.localStorage.removeItem(key);
      return null;
    }

    if (!Array.isArray(parsed.rowIds) || !parsed.rowProducts || !parsed.quantities) {
      window.localStorage.removeItem(key);
      return null;
    }

    if (!hasActualDraftItems(parsed)) {
      window.localStorage.removeItem(key);
      return null;
    }

    return parsed as LocalBillItemsDraft;
  } catch (err) {
    console.warn("Failed to load local bill draft:", err);
    return null;
  }
}

/**
 * Explicitly clears the local draft from localStorage.
 */
export function clearLocalBillDraft(key: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.removeItem(key);
  } catch (err) {
    console.warn("Failed to clear local bill draft:", err);
  }
}
