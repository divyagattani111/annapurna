import React from "react";
import { ArrowRightLeft } from "lucide-react";
import { D, str, type Row } from "../utils/helpers";

export interface StockSplitSuggestion {
  currentProduct: Row;
  nextProduct: Row;
  keepQty: string;
  remainderQty: string;
  availableDisplay: string;
  nextAvailableDisplay: string;
}

function formatQtyClean(d: ReturnType<typeof D>): string {
  if (d.isInteger()) return d.toFixed(0);
  return d.toDecimalPlaces(4).toString();
}

/**
 * Finds an explicitly linked replacement product (walking chained `replaces_product_id`
 * links with cycle protection, never auto-grouped by sub_category) when entered quantity
 * (in Base UOM / m) exceeds available saleable stock on the selected product.
 */
export function findReplacementSplitSuggestion(
  products: Row[],
  productId: string,
  enteredQty: string,
  alreadyUsedProductIds: Set<string>,
): StockSplitSuggestion | null {
  const trimmed = (enteredQty || "").trim();
  const normalized = trimmed.startsWith(".") ? `0${trimmed}` : trimmed;
  if (!productId || !normalized || !/^\d+(\.\d+)?$/.test(normalized)) {
    return null;
  }
  const entered = D(normalized);
  if (!entered.gt(0)) return null;

  const current = products.find((p) => str(p.id) === productId);
  if (!current || current.stock_qty_pac === undefined) return null;

  const available = D(str(current.stock_qty_pac || "0"));
  if (!available.gt(0) || !entered.gt(available)) return null;

  // Walk explicit replacement chain (BFS) to find the nearest linked product with stock > 0
  const visited = new Set<string>([productId]);
  const queue: string[] = [productId];
  let next: Row | null = null;

  while (queue.length > 0) {
    const curId = queue.shift()!;
    const curProd = products.find((p) => str(p.id) === curId);
    const neighbors = products.filter((p) => {
      const pid = str(p.id);
      if (visited.has(pid)) return false;
      return (
        str(p.replaces_product_id) === curId ||
        (curProd ? str(curProd.replaces_product_id) === pid : false)
      );
    });
    for (const cand of neighbors) {
      const pid = str(cand.id);
      visited.add(pid);
      if (
        cand.active !== false &&
        !alreadyUsedProductIds.has(pid) &&
        D(str(cand.stock_qty_pac || "0")).gt(0)
      ) {
        next = cand;
        break;
      }
      queue.push(pid);
    }
    if (next) break;
  }

  if (!next) return null;

  const remainder = entered.minus(available);
  if (!available.gt(0) || !remainder.gt(0)) return null;

  return {
    currentProduct: current,
    nextProduct: next,
    keepQty: formatQtyClean(available),
    remainderQty: formatQtyClean(remainder),
    availableDisplay: `${formatQtyClean(available)} m`,
    nextAvailableDisplay: `${formatQtyClean(D(str(next.stock_qty_pac || "0")))} m`,
  };
}

export function StockSplitBanner({
  suggestion,
  onApplySplit,
  onDismiss,
}: {
  suggestion: StockSplitSuggestion;
  onApplySplit: (s: StockSplitSuggestion) => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: 10,
        padding: "8px 12px",
        marginTop: 6,
        borderRadius: 10,
        background: "#fff7ed",
        border: "1px solid #fdba74",
        color: "#9a3412",
        fontSize: "0.84rem",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "1 1 260px" }}>
        <ArrowRightLeft size={15} color="#c2410c" style={{ flexShrink: 0 }} />
        <span>
          Only <strong>{suggestion.availableDisplay}</strong> left in{" "}
          <strong>{str(suggestion.currentProduct.code)}</strong>. Use{" "}
          <strong>{suggestion.keepQty}</strong> on{" "}
          <strong>{str(suggestion.currentProduct.code)}</strong> +{" "}
          <strong>{suggestion.remainderQty}</strong> on{" "}
          <strong>{str(suggestion.nextProduct.code)}</strong> (
          {suggestion.nextAvailableDisplay} available)?
        </span>
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button
          type="button"
          onClick={() => onApplySplit(suggestion)}
          style={{
            background: "#c2410c",
            color: "#fff",
            border: "none",
            borderRadius: 7,
            padding: "5px 11px",
            fontWeight: 700,
            fontSize: "0.8rem",
            cursor: "pointer",
          }}
        >
          Yes, Split into 2 Rows
        </button>
        <button
          type="button"
          onClick={onDismiss}
          style={{
            background: "#fff",
            color: "#57534e",
            border: "1px solid #d6d3d1",
            borderRadius: 7,
            padding: "5px 10px",
            fontWeight: 600,
            fontSize: "0.8rem",
            cursor: "pointer",
          }}
        >
          Keep on {str(suggestion.currentProduct.code)}
        </button>
      </div>
    </div>
  );
}
