import React, { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Download,
  Package,
  Plus,
  RefreshCw,
  Search,
  Upload,
} from "lucide-react";
import { encodeCsvRows } from "@ledger/contracts";
import { api, ApiError } from "../api";
import { Button, DateInput, Empty } from "./ui";
import { D, arr, dateLabel, rupees, str, type Row } from "../utils/helpers";

type PreviewItem = {
  status: "matched" | "new_code" | "missing_from_csv";
  itemCode: string;
  itemDescription: string;
  itemStatus: string;
  mrp: string | null;
  excelSaleablePac: string;
  excelDamagePac: string;
  existingProductId: string | null;
  existingCode: string | null;
  existingName: string | null;
  existingRate: string | null;
  currentStockPac: string;
  currentDamagePac: string;
  currentMrp: string | null;
  qtyDiffPac: string;
  damageDiffPac: string;
  mrpChanged: boolean;
};

type PreviewResponse = {
  asOnDate: string | null;
  warehouse: string | null;
  totalParsed: number;
  matchedCount: number;
  newCodesCount: number;
  mrpChangesCount: number;
  missingFromCsvCount?: number;
  items: PreviewItem[];
};

type ItemDecision = {
  action: "update" | "link_replaces" | "create_new" | "skip";
  replacesProductId?: string;
  rate?: string;
};

function fmtPac(v: unknown): string {
  const s = str(v || "0");
  const d = D(s);
  if (d.isInteger()) return d.toFixed(0);
  return d.toDecimalPlaces(2).toString();
}

const NOISE_TOKENS = new Set(["pi", "npct", "npct1", "md", "md1", "var", "fft", "fft2", "new", "v2", "v3"]);

function tokenizeProductName(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/_\d+$/g, "")
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !NOISE_TOKENS.has(t));
}

export function findSimilarProducts(description: string, products: Row[], limit = 3): Row[] {
  const targetTokens = tokenizeProductName(description);
  if (targetTokens.length === 0) return [];
  const targetSet = new Set(targetTokens);

  const scored = products
    .map((p) => {
      const candTokens = tokenizeProductName(str(p.name));
      if (candTokens.length === 0) return { p, score: 0 };
      const candSet = new Set(candTokens);
      let overlap = 0;
      for (const t of targetSet) {
        if (candSet.has(t)) overlap++;
      }
      if (overlap === 0) return { p, score: 0 };
      const union = new Set([...targetSet, ...candSet]).size;
      const jaccard = overlap / union;
      return { p, score: jaccard };
    })
    .filter((x) => x.score >= 0.6)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, limit).map((x) => x.p);
}

export function GodownStockPanel({
  masters,
  defaultDate,
}: {
  masters: Row;
  defaultDate: string;
}) {
  const qc = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const products = useMemo(
    () =>
      arr(masters.products).filter(
        (p) =>
          !p.category ||
          p.category === "CG-01 CIGARETTE" ||
          p.category === "cigarette",
      ),
    [masters.products],
  );

  const [selectedDate, setSelectedDate] = useState(defaultDate);
  const [search, setSearch] = useState("");
  const [stockFilter, setStockFilter] = useState<
    "all" | "in_stock" | "out_of_stock" | "low" | "damage"
  >("all");

  // Morning Sync state
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [filename, setFilename] = useState<string>("");
  const [syncDate, setSyncDate] = useState<string>(defaultDate);
  const [syncFilter, setSyncFilter] = useState<"all" | "diffs" | "new" | "mrp" | "missing">("all");
  const [decisions, setDecisions] = useState<Record<string, ItemDecision>>({});
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [syncSuccess, setSyncSuccess] = useState("");

  // Manual Adjustment state
  const [showAdjust, setShowAdjust] = useState(false);
  const [adjProductId, setAdjProductId] = useState("");
  const [adjType, setAdjType] = useState<"purchase_inward" | "opening" | "adjustment" | "damage_update">("purchase_inward");
  const [adjQty, setAdjQty] = useState("");
  const [adjDamage, setAdjDamage] = useState("0");
  const [adjNote, setAdjNote] = useState("");
  const [adjBusy, setAdjBusy] = useState(false);
  const [adjMsg, setAdjMsg] = useState("");

  const stockQuery = useQuery({
    queryKey: ["godown-stock", selectedDate],
    queryFn: () =>
      api(
        `reports/godown-stock?date=${encodeURIComponent(selectedDate)}`,
        z.any(),
      ),
  });

  const reportItems = useMemo(
    () => arr((stockQuery.data as Row | undefined)?.items),
    [stockQuery.data],
  );
  const recentBatches = useMemo(
    () => arr((stockQuery.data as Row | undefined)?.recentBatches),
    [stockQuery.data],
  );

  const filteredReport = useMemo(() => {
    const q = search.trim().toLowerCase();
    return reportItems.filter((r) => {
      if (q) {
        const hay = `${str(r.code)} ${str(r.name)} ${str(r.replaces_code)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const closing = D(str(r.closing_pac || "0"));
      const dmg = D(str(r.damage_pac || "0"));
      if (stockFilter === "in_stock" && !closing.gt(0)) return false;
      if (stockFilter === "out_of_stock" && !closing.lte(0)) return false;
      if (stockFilter === "low" && !(closing.gt(0) && closing.lt(50))) return false;
      if (stockFilter === "damage" && !dmg.gt(0)) return false;
      return true;
    });
  }, [reportItems, search, stockFilter]);

  const totals = useMemo(() => {
    let totalSaleable = D(0);
    let totalDamage = D(0);
    let outOfStockCount = 0;
    for (const r of reportItems) {
      const c = D(str(r.closing_pac || "0"));
      const d = D(str(r.damage_pac || "0"));
      if (c.gt(0)) totalSaleable = totalSaleable.plus(c);
      if (c.lte(0)) outOfStockCount++;
      if (d.gt(0)) totalDamage = totalDamage.plus(d);
    }
    return {
      totalSaleable: fmtPac(totalSaleable.toFixed()),
      totalDamage: fmtPac(totalDamage.toFixed()),
      outOfStockCount,
      inStockCount: reportItems.length - outOfStockCount,
    };
  }, [reportItems]);

  async function handleCsvFile(file: File) {
    setSyncError("");
    setSyncSuccess("");
    setFilename(file.name);
    setSyncBusy(true);
    try {
      const csvText = await file.text();
      const res = (await api("stock/sync/preview", z.any(), { csvText }, "POST")) as PreviewResponse;

      const initDecisions: Record<string, ItemDecision> = {};
      for (const item of res.items) {
        if (item.status === "matched") {
          initDecisions[item.itemCode] = { action: "update" };
        } else if (item.status === "missing_from_csv") {
          initDecisions[item.itemCode] = { action: "skip" };
        } else {
          const suggested = findSimilarProducts(item.itemDescription, products, 1);
          if (suggested.length > 0) {
            initDecisions[item.itemCode] = {
              action: "link_replaces",
              replacesProductId: str(suggested[0].id),
            };
          } else {
            initDecisions[item.itemCode] = { action: "create_new" };
          }
        }
      }
      setDecisions(initDecisions);
      setPreview(res);
      if (res.newCodesCount > 0) setSyncFilter("new");
      else setSyncFilter("diffs");
    } catch (err) {
      setSyncError(
        err instanceof ApiError ? err.message : "Failed to parse ITC stock CSV",
      );
    } finally {
      setSyncBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function handleCommitSync() {
    if (!preview) return;
    setSyncError("");
    setSyncSuccess("");
    setSyncBusy(true);
    try {
      const payloadItems = preview.items.map((item) => {
        const d = decisions[item.itemCode] ?? {
          action: item.status === "matched" ? "update" : "create_new",
        };
        return {
          itemCode: item.itemCode,
          itemDescription: item.itemDescription,
          mrp: item.mrp,
          saleableQtyPac: item.excelSaleablePac,
          damageQtyPac: item.excelDamagePac,
          action: d.action,
          replacesProductId: d.replacesProductId || null,
          rate: d.rate || undefined,
        };
      });

      const res = (await api(
        "stock/sync/commit",
        z.any(),
        {
          date: syncDate,
          sourceFilename: filename || null,
          asOnDate: preview.asOnDate,
          warehouse: preview.warehouse,
          items: payloadItems,
        },
        "POST",
      )) as {
        movementsPosted: number;
        newProductsLinked: number;
        newProductsCreated: number;
        mrpChangesCount: number;
      };

      setSyncSuccess(
        `Morning Sync Saved: ${res.movementsPosted} stock updates, ${res.newProductsLinked} linked replacements, ${res.newProductsCreated} new products added.`,
      );
      setPreview(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["godown-stock"] }),
        qc.invalidateQueries({ queryKey: ["bootstrap"] }),
      ]);
    } catch (err) {
      setSyncError(
        err instanceof ApiError ? err.message : "Failed to save Morning Sync",
      );
    } finally {
      setSyncBusy(false);
    }
  }

  async function handleManualAdjustment(e: React.FormEvent) {
    e.preventDefault();
    if (!adjProductId) return;
    setAdjBusy(true);
    setAdjMsg("");
    try {
      await api(
        "stock/adjustment",
        z.any(),
        {
          productId: adjProductId,
          date: selectedDate,
          movementType: adjType,
          qtyPac: adjQty || "0",
          damageQtyPac: adjDamage || "0",
          note: adjNote.trim(),
        },
        "POST",
      );
      setAdjQty("");
      setAdjDamage("0");
      setAdjNote("");
      setAdjMsg("Stock movement recorded.");
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["godown-stock"] }),
        qc.invalidateQueries({ queryKey: ["bootstrap"] }),
      ]);
    } catch (err) {
      setAdjMsg(err instanceof ApiError ? err.message : "Failed to save adjustment");
    } finally {
      setAdjBusy(false);
    }
  }

  const previewRows = useMemo(() => {
    if (!preview) return [];
    return preview.items.filter((item) => {
      if (syncFilter === "new") return item.status === "new_code";
      if (syncFilter === "missing") return item.status === "missing_from_csv";
      if (syncFilter === "mrp") return item.mrpChanged;
      if (syncFilter === "diffs") {
        return (
          item.status === "new_code" ||
          item.status === "missing_from_csv" ||
          !D(item.qtyDiffPac).isZero() ||
          !D(item.damageDiffPac).isZero()
        );
      }
      return true;
    });
  }, [preview, syncFilter]);

  return (
    <div style={{ display: "grid", gap: 16, marginTop: 8 }}>
      {/* Morning ITC Stock Sync Card */}
      <section
        className="panel"
        style={{
          borderRadius: 16,
          border: "1px solid #fed7aa",
          background: "linear-gradient(135deg, #fff7ed 0%, #ffffff 100%)",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 12,
          }}
        >
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Package size={18} color="#c2410c" />
              <strong style={{ fontSize: "1.02rem", color: "#9a3412" }}>
                Morning ITC Stock Sync (Available Book Stock CSV)
              </strong>
            </div>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: "0.85rem" }}>
              Upload ITC&apos;s morning Available Book Stock CSV before billing starts to update godown Base UOM (m) stock, link replacement codes, and spot MRP changes.
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleCsvFile(f);
              }}
            />
            <Button
              className="primary"
              disabled={syncBusy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} />
              {syncBusy ? "Reading CSV…" : "Upload ITC Stock CSV"}
            </Button>
          </div>
        </div>

        {syncError && (
          <div
            style={{
              marginTop: 12,
              padding: "10px 12px",
              borderRadius: 10,
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#991b1b",
              fontSize: "0.88rem",
            }}
          >
            {syncError}
          </div>
        )}

        {syncSuccess && (
          <div
            style={{
              marginTop: 12,
              padding: "10px 12px",
              borderRadius: 10,
              background: "#ecfdf5",
              border: "1px solid #a7f3d0",
              color: "#065f46",
              fontSize: "0.88rem",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <CheckCircle2 size={16} />
            {syncSuccess}
          </div>
        )}

        {preview && (
          <div style={{ marginTop: 16 }}>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 10,
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 12px",
                background: "#fff",
                borderRadius: 12,
                border: "1px solid #e7e5e4",
                marginBottom: 12,
              }}
            >
              <div style={{ display: "flex", flexWrap: "wrap", gap: 14, fontSize: "0.86rem" }}>
                <span>
                  File: <strong>{filename}</strong>
                </span>
                {preview.asOnDate && (
                  <span>
                    ITC Date: <strong>{preview.asOnDate}</strong>
                  </span>
                )}
                <span>
                  Parsed: <strong>{preview.totalParsed}</strong>
                </span>
                <span style={{ color: "#15803d" }}>
                  Matched: <strong>{preview.matchedCount}</strong>
                </span>
                <span style={{ color: preview.newCodesCount > 0 ? "#c2410c" : "#57534e" }}>
                  New Codes: <strong>{preview.newCodesCount}</strong>
                </span>
                <span style={{ color: preview.mrpChangesCount > 0 ? "#b45309" : "#57534e" }}>
                  MRP Changes: <strong>{preview.mrpChangesCount}</strong>
                </span>
                {(preview.missingFromCsvCount ?? 0) > 0 && (
                  <span style={{ color: "#b91c1c" }}>
                    Missing from CSV: <strong>{preview.missingFromCsvCount}</strong>
                  </span>
                )}
              </div>

              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <span style={{ fontSize: "0.82rem", color: "#57534e" }}>Posting Date:</span>
                <DateInput value={syncDate} onChange={setSyncDate} />
                <Button className="secondary" onClick={() => setPreview(null)} disabled={syncBusy}>
                  Cancel
                </Button>
                <Button className="primary" onClick={() => void handleCommitSync()} disabled={syncBusy}>
                  {syncBusy ? "Saving…" : "Confirm Morning Stock Sync"}
                </Button>
              </div>
            </div>

            <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
              {(
                [
                  ["diffs", "Qty Differences & New"],
                  ["new", `New ITC Codes (${preview.newCodesCount})`],
                  ["missing", `Missing from CSV (${preview.missingFromCsvCount ?? 0})`],
                  ["mrp", `MRP Alerts (${preview.mrpChangesCount})`],
                  ["all", `All Rows (${preview.totalParsed})`],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSyncFilter(id)}
                  style={{
                    padding: "5px 12px",
                    borderRadius: 999,
                    border: syncFilter === id ? "1px solid #c2410c" : "1px solid #d6d3d1",
                    background: syncFilter === id ? "#ffedd5" : "#fff",
                    color: syncFilter === id ? "#9a3412" : "#57534e",
                    fontSize: "0.82rem",
                    fontWeight: syncFilter === id ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <div style={{ maxHeight: 420, overflow: "auto", border: "1px solid #e7e5e4", borderRadius: 12, background: "#fff" }}>
              <table className="data-table" style={{ width: "100%", fontSize: "0.84rem" }}>
                <thead>
                  <tr>
                    <th>Status</th>
                    <th>ITC Code</th>
                    <th>Description</th>
                    <th style={{ textAlign: "right" }}>MRP</th>
                    <th style={{ textAlign: "right" }}>App Stock</th>
                    <th style={{ textAlign: "right" }}>ITC CSV (m)</th>
                    <th style={{ textAlign: "right" }}>Diff</th>
                    <th>Action / Replacement Link</th>
                  </tr>
                </thead>
                <tbody>
                  {previewRows.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: "center", padding: 20, color: "#78716c" }}>
                        No rows match this filter.
                      </td>
                    </tr>
                  ) : (
                    previewRows.map((item) => {
                      const d = decisions[item.itemCode] ?? {
                        action: item.status === "matched" ? "update" : "create_new",
                      };
                      const diffNum = D(item.qtyDiffPac);
                      return (
                        <tr key={item.itemCode}>
                          <td>
                            {item.status === "new_code" ? (
                              <span
                                style={{
                                  background: "#ffedd5",
                                  color: "#9a3412",
                                  padding: "2px 8px",
                                  borderRadius: 999,
                                  fontWeight: 700,
                                  fontSize: "0.75rem",
                                }}
                              >
                                NEW CODE
                              </span>
                            ) : item.status === "missing_from_csv" ? (
                              <span
                                style={{
                                  background: "#fee2e2",
                                  color: "#991b1b",
                                  padding: "2px 8px",
                                  borderRadius: 999,
                                  fontWeight: 700,
                                  fontSize: "0.75rem",
                                }}
                              >
                                MISSING IN CSV
                              </span>
                            ) : item.mrpChanged ? (
                              <span
                                style={{
                                  background: "#fef3c7",
                                  color: "#92400e",
                                  padding: "2px 8px",
                                  borderRadius: 999,
                                  fontWeight: 700,
                                  fontSize: "0.75rem",
                                }}
                              >
                                MRP CHANGED
                              </span>
                            ) : (
                              <span style={{ color: "#15803d", fontWeight: 600, fontSize: "0.78rem" }}>
                                Matched
                              </span>
                            )}
                          </td>
                          <td>
                            <strong>{item.itemCode}</strong>
                          </td>
                          <td>
                            <div>{item.existingName || item.itemDescription}</div>
                            {item.existingName && item.existingName !== item.itemDescription && (
                              <div className="muted" style={{ fontSize: "0.75rem" }}>
                                CSV: {item.itemDescription}
                              </div>
                            )}
                          </td>
                          <td style={{ textAlign: "right" }}>
                            {item.mrp ? `₹${item.mrp}` : "—"}
                            {item.mrpChanged && item.currentMrp && (
                              <div style={{ fontSize: "0.74rem", color: "#b45309" }}>
                                was ₹{item.currentMrp}
                              </div>
                            )}
                          </td>
                          <td style={{ textAlign: "right" }}>{fmtPac(item.currentStockPac)}</td>
                          <td style={{ textAlign: "right", fontWeight: 700 }}>
                            {fmtPac(item.excelSaleablePac)}
                          </td>
                          <td
                            style={{
                              textAlign: "right",
                              fontWeight: 700,
                              color: diffNum.gt(0)
                                ? "#15803d"
                                : diffNum.lt(0)
                                  ? "#b91c1c"
                                  : "#78716c",
                            }}
                          >
                            {diffNum.gt(0) ? `+${fmtPac(item.qtyDiffPac)}` : fmtPac(item.qtyDiffPac)}
                          </td>
                          <td>
                            {item.status === "matched" ? (
                              <select
                                value={d.action}
                                onChange={(e) =>
                                  setDecisions((prev) => ({
                                    ...prev,
                                    [item.itemCode]: {
                                      ...d,
                                      action: e.target.value as ItemDecision["action"],
                                    },
                                  }))
                                }
                                style={{ fontSize: "0.8rem", padding: "4px 6px", borderRadius: 6 }}
                              >
                                <option value="update">Sync to CSV Qty</option>
                                <option value="skip">Skip</option>
                              </select>
                            ) : item.status === "missing_from_csv" ? (
                              <select
                                value={d.action}
                                onChange={(e) =>
                                  setDecisions((prev) => ({
                                    ...prev,
                                    [item.itemCode]: {
                                      ...d,
                                      action: e.target.value as ItemDecision["action"],
                                    },
                                  }))
                                }
                                style={{ fontSize: "0.8rem", padding: "4px 6px", borderRadius: 6 }}
                              >
                                <option value="skip">Keep App Stock</option>
                                <option value="update">Zero Out (Set to 0)</option>
                              </select>
                            ) : (() => {
                              const suggested = findSimilarProducts(item.itemDescription, products, 3);
                              const best = suggested[0];
                              const suggestedIds = new Set(suggested.map((s) => str(s.id)));
                              const others = products.filter((p) => !suggestedIds.has(str(p.id)));
                              const selectVal =
                                d.action === "link_replaces" && best && d.replacesProductId === str(best.id)
                                  ? `suggest:${str(best.id)}`
                                  : d.action;
                              return (
                                <div style={{ display: "grid", gap: 4 }}>
                                  <select
                                    value={selectVal}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      if (val.startsWith("suggest:")) {
                                        const targetId = val.slice(8);
                                        setDecisions((prev) => ({
                                          ...prev,
                                          [item.itemCode]: {
                                            action: "link_replaces",
                                            replacesProductId: targetId,
                                          },
                                        }));
                                      } else {
                                        setDecisions((prev) => ({
                                          ...prev,
                                          [item.itemCode]: {
                                            ...d,
                                            action: val as ItemDecision["action"],
                                          },
                                        }));
                                      }
                                    }}
                                    style={{ fontSize: "0.8rem", padding: "4px 6px", borderRadius: 6 }}
                                  >
                                    {best && (
                                      <option value={`suggest:${str(best.id)}`}>
                                        ★ Replaces {str(best.code)} — {str(best.name)}
                                      </option>
                                    )}
                                    <option value="link_replaces">Replaces Existing Product…</option>
                                    <option value="create_new">Add as Brand-New Product</option>
                                    <option value="skip">Skip</option>
                                  </select>
                                  {d.action === "link_replaces" && !(best && d.replacesProductId === str(best.id)) && (
                                    <select
                                      value={d.replacesProductId || ""}
                                      onChange={(e) =>
                                        setDecisions((prev) => ({
                                          ...prev,
                                          [item.itemCode]: {
                                            ...d,
                                            replacesProductId: e.target.value,
                                          },
                                        }))
                                      }
                                      style={{ fontSize: "0.78rem", padding: "4px 6px", borderRadius: 6 }}
                                    >
                                      <option value="">-- Select Old Product to Replace --</option>
                                      {suggested.length > 0 && (
                                        <optgroup label="★ Suggested Matches">
                                          {suggested.map((p) => (
                                            <option key={str(p.id)} value={str(p.id)}>
                                              ★ {str(p.code)} — {str(p.name)} ({fmtPac(p.stock_qty_pac)} m)
                                            </option>
                                          ))}
                                        </optgroup>
                                      )}
                                      <optgroup label="All Cigarette Products">
                                        {others.map((p) => (
                                          <option key={str(p.id)} value={str(p.id)}>
                                            {str(p.code)} — {str(p.name)} ({fmtPac(p.stock_qty_pac)} m)
                                          </option>
                                        ))}
                                      </optgroup>
                                    </select>
                                  )}
                                  {d.action === "create_new" && (
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      placeholder="Selling rate ₹ / m (optional, confirms now)"
                                      value={d.rate || ""}
                                      onChange={(e) =>
                                        setDecisions((prev) => ({
                                          ...prev,
                                          [item.itemCode]: {
                                            ...d,
                                            rate: e.target.value,
                                          },
                                        }))
                                      }
                                      style={{ fontSize: "0.78rem", padding: "4px 6px", borderRadius: 6 }}
                                    />
                                  )}
                                </div>
                              );
                            })()}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* Live Godown Stock Report */}
      <section className="panel" style={{ borderRadius: 16 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 12,
            marginBottom: 14,
          }}
        >
          <div>
            <strong style={{ fontSize: "0.95rem", color: "#44403c" }}>
              LIVE GODOWN STOCK LEDGER (BASE UOM / m)
            </strong>
            <div style={{ display: "flex", gap: 14, marginTop: 6, fontSize: "0.84rem", flexWrap: "wrap" }}>
              <span>
                Saleable Total: <strong style={{ color: "#15803d" }}>{totals.totalSaleable} m</strong>
              </span>
              <span>
                Damage Total: <strong style={{ color: "#b45309" }}>{totals.totalDamage} PAC</strong>
              </span>
              <span>
                In Stock SKUs: <strong>{totals.inStockCount}</strong>
              </span>
              <span>
                Out of Stock: <strong style={{ color: "#78716c" }}>{totals.outOfStockCount}</strong>
              </span>
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <DateInput value={selectedDate} onChange={setSelectedDate} />
            <Button
              className="secondary"
              disabled={filteredReport.length === 0}
              onClick={() => {
                const csvRows = filteredReport.map((r) => ({
                  Code: str(r.code),
                  Product: str(r.name),
                  "Opening (m)": fmtPac(r.opening_pac),
                  "Inward / Sync (m)": fmtPac(r.inward_pac),
                  "Billed (m)": fmtPac(r.billed_pac),
                  "Returned (m)": fmtPac(r.returned_pac),
                  "Live Stock (m)": fmtPac(r.closing_pac),
                  "Damage (PAC)": fmtPac(r.damage_pac),
                  MRP: str(r.latest_mrp || ""),
                  "Selling Rate": str(r.selling_rate || ""),
                }));
                const blob = new Blob([encodeCsvRows(csvRows)], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `godown-stock-${selectedDate}.csv`;
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}
            >
              <Download size={14} /> Export CSV
            </Button>
            <Button className="secondary" onClick={() => setShowAdjust((v) => !v)}>
              <Plus size={14} /> Manual Stock Entry
            </Button>
            <Button className="secondary" onClick={() => void stockQuery.refetch()}>
              <RefreshCw size={14} />
            </Button>
          </div>
        </div>

        {showAdjust && (
          <form
            onSubmit={handleManualAdjustment}
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
              gap: 10,
              padding: 12,
              background: "#fafaf9",
              borderRadius: 12,
              border: "1px solid #e7e5e4",
              marginBottom: 14,
              alignItems: "end",
            }}
          >
            <div>
              <label style={{ fontSize: "0.78rem", fontWeight: 600 }}>Product</label>
              <select
                value={adjProductId}
                onChange={(e) => setAdjProductId(e.target.value)}
                required
                style={{ width: "100%", padding: "6px 8px", borderRadius: 8 }}
              >
                <option value="">Select product…</option>
                {products.map((p) => (
                  <option key={str(p.id)} value={str(p.id)}>
                    {str(p.code)} — {str(p.name)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ fontSize: "0.78rem", fontWeight: 600 }}>Movement Type</label>
              <select
                value={adjType}
                onChange={(e) => setAdjType(e.target.value as typeof adjType)}
                style={{ width: "100%", padding: "6px 8px", borderRadius: 8 }}
              >
                <option value="purchase_inward">Purchase Inward (+)</option>
                <option value="opening">Opening Stock</option>
                <option value="adjustment">Audit Adjustment (+/-)</option>
                <option value="damage_update">Damage Update</option>
              </select>
            </div>
            <div>
              <label style={{ fontSize: "0.78rem", fontWeight: 600 }}>Saleable Qty (Base UOM / m)</label>
              <input
                type="text"
                value={adjQty}
                onChange={(e) => setAdjQty(e.target.value)}
                placeholder="e.g. 100 or -5"
                style={{ width: "100%", padding: "6px 8px", borderRadius: 8 }}
              />
            </div>
            <div>
              <label style={{ fontSize: "0.78rem", fontWeight: 600 }}>Damage Qty (PAC)</label>
              <input
                type="text"
                value={adjDamage}
                onChange={(e) => setAdjDamage(e.target.value)}
                placeholder="0"
                style={{ width: "100%", padding: "6px 8px", borderRadius: 8 }}
              />
            </div>
            <div>
              <label style={{ fontSize: "0.78rem", fontWeight: 600 }}>Note / Invoice #</label>
              <input
                type="text"
                value={adjNote}
                onChange={(e) => setAdjNote(e.target.value)}
                placeholder="Optional note"
                style={{ width: "100%", padding: "6px 8px", borderRadius: 8 }}
              />
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <Button className="primary" type="submit" disabled={adjBusy}>
                {adjBusy ? "Saving…" : "Save"}
              </Button>
            </div>
            {adjMsg && (
              <div style={{ gridColumn: "1 / -1", fontSize: "0.82rem", color: "#9a3412" }}>
                {adjMsg}
              </div>
            )}
          </form>
        )}

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
            marginBottom: 12,
          }}
        >
          <div style={{ position: "relative", minWidth: 240, flex: "1 1 240px", maxWidth: 360 }}>
            <Search
              size={14}
              style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "#78716c" }}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search code or product name…"
              style={{ width: "100%", paddingLeft: 30 }}
            />
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {(
              [
                ["all", "All"],
                ["in_stock", "In Stock (>0)"],
                ["low", "Low (<50)"],
                ["out_of_stock", "Out of Stock (0)"],
                ["damage", "Has Damage"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setStockFilter(id)}
                style={{
                  padding: "5px 11px",
                  borderRadius: 999,
                  border: stockFilter === id ? "1px solid #c2410c" : "1px solid #d6d3d1",
                  background: stockFilter === id ? "#ffedd5" : "#fff",
                  color: stockFilter === id ? "#9a3412" : "#57534e",
                  fontSize: "0.82rem",
                  fontWeight: stockFilter === id ? 700 : 500,
                  cursor: "pointer",
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {stockQuery.isLoading ? (
          <div className="muted" style={{ padding: 20 }}>
            Loading godown stock…
          </div>
        ) : filteredReport.length === 0 ? (
          <Empty text="No stock items match. Upload your Morning ITC Book Stock CSV above or add a manual stock entry to start tracking godown quantities." />
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="data-table" style={{ width: "100%", fontSize: "0.85rem" }}>
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Product</th>
                  <th style={{ textAlign: "right" }}>Opening</th>
                  <th style={{ textAlign: "right" }}>Inward / Sync</th>
                  <th style={{ textAlign: "right" }}>Billed</th>
                  <th style={{ textAlign: "right" }}>Returned</th>
                  <th style={{ textAlign: "right" }}>Live Stock (m)</th>
                  <th style={{ textAlign: "right" }}>Damage</th>
                  <th style={{ textAlign: "right" }}>MRP</th>
                  <th style={{ textAlign: "right" }}>Selling Rate</th>
                </tr>
              </thead>
              <tbody>
                {filteredReport.map((r) => {
                  const closing = D(str(r.closing_pac || "0"));
                  const dmg = D(str(r.damage_pac || "0"));
                  const isNeg = closing.lt(0);
                  const isZero = closing.eq(0);
                  return (
                    <tr key={str(r.id)} style={{ opacity: isZero ? 0.65 : 1 }}>
                      <td>
                        <strong>{str(r.code)}</strong>
                      </td>
                      <td>
                        <div>{str(r.name)}</div>
                        {Boolean(r.replaces_code) && (
                          <div
                            style={{
                              fontSize: "0.75rem",
                              color: "#9a3412",
                              display: "flex",
                              alignItems: "center",
                              gap: 4,
                            }}
                          >
                            <ArrowRightLeft size={11} /> Replaces {str(r.replaces_code)}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: "right" }}>{fmtPac(r.opening_pac)}</td>
                      <td style={{ textAlign: "right", color: "#15803d" }}>
                        {D(str(r.inward_pac || "0")).gt(0)
                          ? `+${fmtPac(r.inward_pac)}`
                          : fmtPac(r.inward_pac)}
                      </td>
                      <td style={{ textAlign: "right", color: "#b91c1c" }}>
                        {fmtPac(r.billed_pac)}
                      </td>
                      <td style={{ textAlign: "right", color: "#0369a1" }}>
                        {fmtPac(r.returned_pac)}
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          fontWeight: 800,
                          color: isNeg ? "#dc2626" : isZero ? "#78716c" : "#15803d",
                        }}
                      >
                        {isNeg && <AlertTriangle size={12} style={{ marginRight: 4, verticalAlign: "middle" }} />}
                        {fmtPac(r.closing_pac)}
                      </td>
                      <td style={{ textAlign: "right", color: dmg.gt(0) ? "#b45309" : "#78716c" }}>
                        {fmtPac(r.damage_pac)}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        {r.latest_mrp ? rupees(str(r.latest_mrp)) : "—"}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        {r.selling_rate ? rupees(str(r.selling_rate)) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {recentBatches.length > 0 && (
          <div style={{ marginTop: 18, paddingTop: 12, borderTop: "1px solid #e7e5e4" }}>
            <strong style={{ fontSize: "0.82rem", color: "#57534e" }}>
              Recent Morning ITC Syncs
            </strong>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
              {recentBatches.map((b) => (
                <div
                  key={str(b.id)}
                  style={{
                    padding: "6px 10px",
                    borderRadius: 10,
                    background: "#fafaf9",
                    border: "1px solid #e7e5e4",
                    fontSize: "0.78rem",
                  }}
                >
                  <strong>{dateLabel(str(b.business_date))}</strong> ·{" "}
                  {str(b.source_filename || "ITC CSV")} ({str(b.total_items)} items)
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
