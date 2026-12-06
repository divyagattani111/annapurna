import React from "react";
import { Banknote } from "lucide-react";
import { formatCents, parseCents, rupees } from "../utils/helpers";

export const NOTE_DENOMINATIONS = [500, 200, 100, 50, 20, 10] as const;

export type NoteDenominationKey = "500" | "200" | "100" | "50" | "20" | "10" | "coins";

export type DenominationCounts = Record<NoteDenominationKey, string>;

export function emptyDenominationCounts(): DenominationCounts {
  return {
    "500": "",
    "200": "",
    "100": "",
    "50": "",
    "20": "",
    "10": "",
    coins: "",
  };
}

/**
 * Computes the exact physical cash total in minor units (paise) using BigInt arithmetic.
 */
export function computeDenominationTotalCents(counts: DenominationCounts): bigint {
  let totalCents = 0n;
  for (const denom of NOTE_DENOMINATIONS) {
    const raw = (counts[String(denom) as NoteDenominationKey] ?? "").trim();
    if (/^\d+$/.test(raw)) {
      totalCents += BigInt(raw) * BigInt(denom) * 100n;
    }
  }
  const coinsRaw = (counts.coins ?? "").replace(/,/g, "").trim();
  if (coinsRaw && /^\d+(?:\.\d{1,2})?$/.test(coinsRaw)) {
    totalCents += parseCents(coinsRaw);
  }
  return totalCents;
}

export function hasAnyDenominationInput(counts: DenominationCounts): boolean {
  return Object.values(counts).some((v) => v.trim() !== "");
}

export function NoteDenominationCounter({
  value,
  onChange,
  onApplyTotal,
  expected,
  compact = false,
  readOnlyPrint = false,
}: {
  value: DenominationCounts;
  onChange: (next: DenominationCounts, totalFormatted: string) => void;
  onApplyTotal?: (totalFormatted: string) => void;
  expected?: string | null;
  compact?: boolean;
  readOnlyPrint?: boolean;
}) {
  const totalCents = computeDenominationTotalCents(value);
  const totalFormatted = formatCents(totalCents);
  const anyEntered = hasAnyDenominationInput(value);
  const expectedCents = expected ? parseCents(expected) : null;
  const diffCents = expectedCents !== null && anyEntered ? totalCents - expectedCents : null;

  const updateField = (key: NoteDenominationKey, raw: string) => {
    const cleaned =
      key === "coins"
        ? raw
            .replace(/[^\d.]/g, "")
            .replace(/(\..*)\./g, "$1")
            .replace(/^(\d*\.\d{0,2}).*$/, "$1")
        : raw.replace(/\D/g, "");
    const next = { ...value, [key]: cleaned };
    const nextTotal = formatCents(computeDenominationTotalCents(next));
    onChange(next, nextTotal);
  };

  return (
    <div
      className="rojmel-denom-box"
      style={{
        background: compact ? "#ffffff" : "#f8fafc",
        border: "1px solid #cbd5e1",
        borderRadius: 10,
        padding: compact ? "10px 12px" : "14px 16px",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Banknote size={15} style={{ color: "#0f766e" }} />
          <strong style={{ fontSize: compact ? 12 : 13, color: "#0f172a" }}>
            Physical Cash Note Denomination Count
          </strong>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {!readOnlyPrint && anyEntered && (
            <button
              type="button"
              className="no-print"
              onClick={() => onChange(emptyDenominationCounts(), "0.00")}
              style={{
                background: "none",
                border: "none",
                color: "#64748b",
                fontSize: 11,
                cursor: "pointer",
                textDecoration: "underline",
              }}
            >
              Clear counts
            </button>
          )}
          <span style={{ fontSize: compact ? 12 : 13, fontWeight: 800, color: "#0f766e" }}>
            Counted Total: {rupees(totalFormatted)}
          </span>
        </div>
      </div>

      <table
        className="rojmel-denom-table"
        style={{
          width: "100%",
          borderCollapse: "collapse",
          fontSize: compact ? 12 : 13,
          background: "#ffffff",
        }}
      >
        <thead>
          <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1", color: "#475569" }}>
            <th style={{ padding: compact ? "5px 8px" : "6px 10px", textAlign: "left" }}>Denomination</th>
            <th style={{ padding: compact ? "5px 8px" : "6px 10px", textAlign: "center", width: compact ? 95 : 130 }}>Count / Qty</th>
            <th style={{ padding: compact ? "5px 8px" : "6px 10px", textAlign: "right" }}>Amount (₹)</th>
          </tr>
        </thead>
        <tbody>
          {NOTE_DENOMINATIONS.map((denom) => {
            const key = String(denom) as NoteDenominationKey;
            const raw = value[key] ?? "";
            const countNum = /^\d+$/.test(raw.trim()) ? BigInt(raw.trim()) : 0n;
            const lineTotal = formatCents(countNum * BigInt(denom) * 100n);
            return (
              <tr key={denom} style={{ borderBottom: "1px solid #f1f5f9" }}>
                <td style={{ padding: compact ? "4px 8px" : "5px 10px", fontWeight: 600, color: "#1e293b" }}>
                  ₹{denom} Notes
                </td>
                <td style={{ padding: compact ? "4px 8px" : "5px 10px", textAlign: "center" }}>
                  {!readOnlyPrint && (
                    <input
                      type="text"
                      inputMode="numeric"
                      className="no-print"
                      aria-label={`₹${denom} note count`}
                      value={raw}
                      onChange={(e) => updateField(key, e.target.value)}
                      placeholder="0"
                      style={{
                        width: "100%",
                        textAlign: "center",
                        padding: compact ? "3px 6px" : "4px 8px",
                        borderRadius: 6,
                        border: "1px solid #cbd5e1",
                        fontSize: compact ? 12 : 13,
                        fontWeight: 600,
                      }}
                    />
                  )}
                  <span className="print-only" style={{ display: readOnlyPrint ? "inline" : undefined }}>
                    {raw.trim() ? raw.trim() : "______"}
                  </span>
                </td>
                <td style={{ padding: compact ? "4px 8px" : "5px 10px", textAlign: "right", fontWeight: 600, color: "#0f172a" }}>
                  {countNum > 0n ? rupees(lineTotal) : <span style={{ color: "#94a3b8" }}>₹0.00</span>}
                </td>
              </tr>
            );
          })}
          <tr style={{ borderBottom: "1px solid #cbd5e1" }}>
            <td style={{ padding: compact ? "4px 8px" : "5px 10px", fontWeight: 600, color: "#1e293b" }}>
              Coins / Loose (₹)
            </td>
            <td style={{ padding: compact ? "4px 8px" : "5px 10px", textAlign: "center" }}>
              {!readOnlyPrint && (
                <input
                  type="text"
                  inputMode="decimal"
                  className="no-print"
                  aria-label="Coins and loose cash amount"
                  value={value.coins ?? ""}
                  onChange={(e) => updateField("coins", e.target.value)}
                  placeholder="0.00"
                  style={{
                    width: "100%",
                    textAlign: "center",
                    padding: compact ? "3px 6px" : "4px 8px",
                    borderRadius: 6,
                    border: "1px solid #cbd5e1",
                    fontSize: compact ? 12 : 13,
                    fontWeight: 600,
                  }}
                />
              )}
              <span className="print-only" style={{ display: readOnlyPrint ? "inline" : undefined }}>
                {value.coins.trim() ? value.coins.trim() : "______"}
              </span>
            </td>
            <td style={{ padding: compact ? "4px 8px" : "5px 10px", textAlign: "right", fontWeight: 600, color: "#0f172a" }}>
              {value.coins.trim() && /^\d+(?:\.\d{1,2})?$/.test(value.coins.trim())
                ? rupees(formatCents(parseCents(value.coins.trim())))
                : <span style={{ color: "#94a3b8" }}>₹0.00</span>}
            </td>
          </tr>
        </tbody>
        <tfoot>
          <tr style={{ background: "#f0fdfa", fontWeight: 800 }}>
            <td style={{ padding: compact ? "6px 8px" : "7px 10px", color: "#0f766e" }}>
              TOTAL PHYSICAL CASH COUNTED
            </td>
            <td style={{ padding: compact ? "6px 8px" : "7px 10px", textAlign: "center", color: "#64748b", fontSize: 11 }}>
              {expected ? `Expected: ${rupees(expected)}` : ""}
            </td>
            <td style={{ padding: compact ? "6px 8px" : "7px 10px", textAlign: "right", color: "#0f766e" }}>
              {rupees(totalFormatted)}
            </td>
          </tr>
        </tfoot>
      </table>

      {(diffCents !== null || onApplyTotal) && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
            marginTop: 8,
            fontSize: 12,
          }}
        >
          {diffCents !== null ? (
            <span style={{ fontWeight: 700, color: diffCents === 0n ? "#166534" : "#b91c1c" }}>
              {diffCents === 0n
                ? "✓ Exact match with Expected Closing Cash"
                : `Difference vs. Expected: ${rupees(formatCents(diffCents))} (${diffCents > 0n ? "Surplus" : "Shortage"})`}
            </span>
          ) : (
            <span style={{ color: "#64748b" }}>Enter note counts to verify drawer balance.</span>
          )}
          {onApplyTotal && anyEntered && (
            <button
              type="button"
              className="no-print"
              onClick={() => onApplyTotal(totalFormatted)}
              style={{
                background: "#0f766e",
                color: "#ffffff",
                border: "none",
                borderRadius: 6,
                padding: "4px 10px",
                fontSize: 11,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Use {rupees(totalFormatted)} in Close Cash Day
            </button>
          )}
        </div>
      )}
    </div>
  );
}
