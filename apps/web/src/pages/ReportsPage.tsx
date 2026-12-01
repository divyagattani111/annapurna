import React, {
  useEffect,
  useRef,
  useState,
  useMemo,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import Decimal from "decimal.js";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Calendar,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Lock,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Printer,
  Search,
  Share2,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  rowsSchema, rowSchema, commandResult, cleanMoney, cleanDecimal,
  encodeCsvRows,
} from "@ledger/contracts";
import { api } from "../api";
import { Button, Field, Empty, Table, DocLink, NoteTooltip, ActorBadge } from "../components/ui";
import {
  D, str, arr, rupees, formatCents, parseCents,
  dateLabel, timeOnlyLabel, resolveTransactionType, type Row,
} from "../utils/helpers";

function reportColumns(rows: Row[]): [string, string, boolean?][] {
  return rows.length
    ? Object.keys(rows[0])
      .filter((k) => k !== "id" && !k.endsWith("_id") && k !== "matches" && (k !== "created_at" || !("date" in rows[0])))
      .map((k) => [
        k,
        k.replaceAll("_", " "),
        /^(amount|expense|due|advance|signed_balance|signed_outstanding|principal|handed_over|credited|returned|in_transit|expected|counted|difference|statement|book|remaining)$/.test(
          k,
        ),
      ])
    : [];
}


export function StockVerificationReport({
  masters,
  onSelect,
  defaultDate,
}: {
  masters: Row;
  onSelect?: (id: string) => void;
  defaultDate: string;
}) {
  const salesmenList = arr(masters.salesmen).filter((s) => s.active);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

  const [loadingSheetFrom, setLoadingSheetFrom] = useState(defaultDate);
  const [loadingSheetTo, setLoadingSheetTo] = useState(defaultDate);
  const [loadingSheetScope, setLoadingSheetScope] = useState<"all" | "route">("all");
  const [selectedSalesmanId, setSelectedSalesmanId] = useState<string>(
    salesmenList[0] ? str(salesmenList[0].id) : "",
  );
  const [selectedBillIds, setSelectedBillIds] = useState<string[]>([]);
  const [hasManuallySelectedBills, setHasManuallySelectedBills] = useState(false);
  const [showReversedBills, setShowReversedBills] = useState(false);
  const [loadingSheetBillSearch, setLoadingSheetBillSearch] = useState("");
  const [copyFeedback, setCopyFeedback] = useState(false);
  const [verifiedItems, setVerifiedItems] = useState<Record<string, boolean>>({});
  const [billsSelectorCollapsed, setBillsSelectorCollapsed] = useState(false);

  // Query bills for the specified date range and route
  const billsQuery = useQuery({
    queryKey: [
      "stock-verification-bills",
      loadingSheetScope === "all" ? "all" : selectedSalesmanId,
      loadingSheetFrom,
      loadingSheetTo,
    ],
    queryFn: () => {
      const params = new URLSearchParams({ kind: "bill", limit: "1000" });
      if (loadingSheetScope === "route" && selectedSalesmanId) {
        params.set("salesmanId", selectedSalesmanId);
      }
      if (loadingSheetFrom.trim()) {
        params.set("from", loadingSheetFrom.trim());
      }
      if (loadingSheetTo.trim()) {
        params.set("to", loadingSheetTo.trim());
      }
      return api<Row[]>(`documents?${params.toString()}`, rowsSchema);
    },
  });

  const loadingBills = useMemo(() => {
    const list = arr(billsQuery.data).filter((b) => showReversedBills || !b.reversed);
    if (!loadingSheetBillSearch.trim()) return list;
    const q = loadingSheetBillSearch.toLowerCase().trim();
    return list.filter((b) => {
      const num = str(b.number).toLowerCase();
      const cName = str((b.data as Row)?.customerName || (b.data as Row)?.customerRef || "").toLowerCase();
      const sName = str(b.salesman_name || "").toLowerCase();
      return num.includes(q) || cName.includes(q) || sName.includes(q);
    });
  }, [billsQuery.data, loadingSheetBillSearch, showReversedBills]);

  const reversedBillsCount = useMemo(() => {
    return arr(billsQuery.data).filter((b) => b.reversed).length;
  }, [billsQuery.data]);

  // Auto-select all available bills on initial load unless user has explicitly customized selection
  useEffect(() => {
    if (!hasManuallySelectedBills && loadingBills.length > 0 && selectedBillIds.length === 0) {
      setSelectedBillIds(loadingBills.map((b) => str(b.id)));
    }
  }, [loadingBills, hasManuallySelectedBills, selectedBillIds.length]);

  // Reset bill selection when route scope, date, or reversed toggle changes
  useEffect(() => {
    setHasManuallySelectedBills(false);
    setSelectedBillIds([]);
  }, [loadingSheetScope, selectedSalesmanId, loadingSheetFrom, loadingSheetTo, showReversedBills]);

  // Query line items across selected bills
  const linesQuery = useQuery({
    queryKey: ["stock-verification-lines", selectedBillIds],
    queryFn: async () => {
      if (selectedBillIds.length === 0) return [];
      return api<Row[]>("documents/lines", rowsSchema, { documentIds: selectedBillIds });
    },
    enabled: selectedBillIds.length > 0,
  });

  // Aggregate items across selected bills
  const aggregatedProducts = useMemo(() => {
    const lines = arr(linesQuery.data);
    const map = new Map<
      string,
      {
        id: string;
        productId: string;
        name: string;
        code: string;
        category: string;
        unit: string;
        rate: string;
        quantity: Decimal;
        grossQuantity: Decimal;
        returnedQuantity: Decimal;
        amount: Decimal;
        billNumbers: string[];
      }
    >();

    for (const l of lines) {
      const snap = (l.snapshot || {}) as Row;
      const name = str(snap.name || l.name || "Item");
      const unit = str(snap.unit || "unit");
      const rawRate = str(snap.rate || snap.masterRate || "0.00");
      const rate = cleanMoney(rawRate) || rawRate;
      const code = str(snap.code || "");
      const category = str(snap.category || "CG-01 CIGARETTE");
      const pId = str(l.product_id || snap.id || "");
      const key = pId ? `p_${pId}` : (code ? `c_${code.toLowerCase()}` : `n_${name.toLowerCase()}`);
      const docNum = str(l.document_number);

      const qty = D(cleanDecimal(l.quantity) || "0");
      const retQty = D(cleanDecimal(l.returned_quantity) || "0");
      const netQty = Decimal.max(0, qty.minus(retQty));
      const amt = D(cleanMoney(l.amount) || "0");
      const unitPrice = qty.gt(0) ? amt.div(qty) : D(0);
      const netAmt = unitPrice.times(netQty);

      const existing = map.get(key);
      if (existing) {
        existing.quantity = existing.quantity.plus(netQty);
        existing.grossQuantity = existing.grossQuantity.plus(qty);
        existing.returnedQuantity = existing.returnedQuantity.plus(retQty);
        existing.amount = existing.amount.plus(netAmt);
        if (docNum && !existing.billNumbers.includes(docNum)) {
          existing.billNumbers.push(docNum);
        }
      } else {
        map.set(key, {
          id: key,
          productId: pId,
          name,
          code,
          category,
          unit,
          rate,
          quantity: netQty,
          grossQuantity: qty,
          returnedQuantity: retQty,
          amount: netAmt,
          billNumbers: docNum ? [docNum] : [],
        });
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.category !== b.category) {
        const aIsCig = a.category === "CG-01 CIGARETTE" || a.category === "cigarette";
        const bIsCig = b.category === "CG-01 CIGARETTE" || b.category === "cigarette";
        if (aIsCig && !bIsCig) return -1;
        if (!aIsCig && bIsCig) return 1;
      }
      return a.name.localeCompare(b.name);
    });
  }, [linesQuery.data]);

  const totalLoadedQty = useMemo(() => {
    return aggregatedProducts.reduce((sum, p) => sum.plus(p.quantity), D(0));
  }, [aggregatedProducts]);

  const totalLoadedAmount = useMemo(() => {
    return aggregatedProducts.reduce((sum, p) => sum.plus(p.amount), D(0));
  }, [aggregatedProducts]);

  const toggleBill = (id: string) => {
    setHasManuallySelectedBills(true);
    setSelectedBillIds((prev) =>
      prev.includes(id) ? prev.filter((bId) => bId !== id) : [...prev, id],
    );
  };

  const toggleAllBills = () => {
    setHasManuallySelectedBills(true);
    if (selectedBillIds.length === loadingBills.length) {
      setSelectedBillIds([]);
    } else {
      setSelectedBillIds(loadingBills.map((b) => str(b.id)));
    }
  };

  const toggleVerified = (key: string) => {
    setVerifiedItems((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const handleCopyList = () => {
    if (aggregatedProducts.length === 0) return;
    const salesmanName =
      loadingSheetScope === "all"
        ? "All Salesmen / Routes"
        : str(salesmenList.find((s) => str(s.id) === selectedSalesmanId)?.name || "Salesman");
    const dateStr =
      !loadingSheetFrom && !loadingSheetTo
        ? "All Dates"
        : loadingSheetFrom === loadingSheetTo
          ? loadingSheetFrom
          : `${loadingSheetFrom || "Start"} to ${loadingSheetTo || "End"}`;

    const lines = [
      `Stock Verification & Loading Sheet - ${salesmanName}`,
      `Date: ${dateStr} | Bills Included: ${selectedBillIds.length}`,
      "--------------------------------------------------",
    ];

    aggregatedProducts.forEach((p, idx) => {
      lines.push(
        `${idx + 1}. ${p.name}${p.code ? ` (${p.code})` : ""} - ${p.quantity.toString()} ${p.unit} @ ₹${p.rate} = ₹${p.amount.toFixed(2)} [Bills: ${p.billNumbers.length}]`,
      );
    });

    lines.push("--------------------------------------------------");
    lines.push(`Total Quantity to Dispatch: ${totalLoadedQty.toString()}`);
    lines.push(`Total Billed Value: ₹${totalLoadedAmount.toFixed(2)}`);

    navigator.clipboard.writeText(lines.join("\n"));
    setCopyFeedback(true);
    setTimeout(() => setCopyFeedback(false), 2000);
  };

  const handleExportCsv = () => {
    if (aggregatedProducts.length === 0) return;
    const csvRows = aggregatedProducts.map((p, idx) => ({
      Index: String(idx + 1),
      "Product Name": p.name,
      "Product Code": p.code,
      Category: p.category,
      "Net Quantity": p.quantity.toString(),
      "Gross Billed": p.grossQuantity.toString(),
      Returned: p.returnedQuantity.toString(),
      Unit: p.unit,
      "Rate (INR)": p.rate,
      "Total Value (INR)": p.amount.toFixed(2),
      "In Bills Count": String(p.billNumbers.length),
      "Bill Numbers": p.billNumbers.join(", "),
    }));
    const csvContent = encodeCsvRows(csvRows);
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `stock-verification-${loadingSheetFrom || "all"}-${loadingSheetTo || "all"}.csv`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <section className="panel" style={{ marginTop: 6, borderRadius: 16, padding: "20px 22px" }}>
      {/* Top Header & Filter Controls Bar */}
      <div
        className="no-print"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          flexWrap: "wrap",
          gap: 16,
          marginBottom: 20,
          paddingBottom: 16,
          borderBottom: "1px solid #e2e8f0",
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 19, color: "#0f172a" }}>
              Stock Verification & Loading Sheet
            </h2>
            <span
              style={{
                background: "#e0f2fe",
                color: "#0369a1",
                fontSize: 12,
                fontWeight: 700,
                padding: "3px 9px",
                borderRadius: 6,
              }}
            >
              {loadingSheetScope === "all"
                ? "All Salesmen / Routes"
                : str(salesmenList.find((s) => str(s.id) === selectedSalesmanId)?.name || "Salesman")}
            </span>
          </div>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            Tally and aggregate all products across billed dispatches to verify physical vehicle loading and warehouse dispatch stock.
          </p>
        </div>

        {/* Controls Bar: Scope Toggle & Date Range Selector */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 12,
          }}
        >
          {/* Salesman Scope Toggle & Dropdown */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              background: "#f8fafc",
              padding: "6px 12px",
              borderRadius: 10,
              border: "1px solid #e2e8f0",
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>Route / Salesman:</span>
            <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
              <button
                type="button"
                onClick={() => setLoadingSheetScope("all")}
                style={{
                  padding: "4px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  borderRadius: 5,
                  border: "1px solid #cbd5e1",
                  background: loadingSheetScope === "all" ? "#0284c7" : "#ffffff",
                  color: loadingSheetScope === "all" ? "#ffffff" : "#475569",
                  cursor: "pointer",
                }}
              >
                All Routes
              </button>
              <button
                type="button"
                onClick={() => setLoadingSheetScope("route")}
                style={{
                  padding: "4px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  borderRadius: 5,
                  border: "1px solid #cbd5e1",
                  background: loadingSheetScope === "route" ? "#0284c7" : "#ffffff",
                  color: loadingSheetScope === "route" ? "#ffffff" : "#475569",
                  cursor: "pointer",
                }}
              >
                Specific Route
              </button>
              {loadingSheetScope === "route" && (
                <select
                  value={selectedSalesmanId}
                  onChange={(e) => setSelectedSalesmanId(e.target.value)}
                  style={{
                    padding: "4px 8px",
                    fontSize: 12,
                    borderRadius: 6,
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                  }}
                >
                  {salesmenList.map((s) => (
                    <option key={str(s.id)} value={str(s.id)}>
                      {str(s.name)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          {/* Date Range Selector */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 10,
              background: "#f8fafc",
              padding: "8px 12px",
              borderRadius: 10,
              border: "1px solid #e2e8f0",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Calendar size={15} style={{ color: "#64748b" }} />
              <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>From:</span>
              <input
                type="date"
                max={today}
                value={loadingSheetFrom}
                onChange={(e) => {
                  const val = e.target.value;
                  setLoadingSheetFrom(val);
                  if (val && loadingSheetTo && val > loadingSheetTo) setLoadingSheetTo(val);
                }}
                style={{
                  padding: "4px 8px",
                  borderRadius: 6,
                  border: "1px solid #cbd5e1",
                  fontSize: 13,
                  background: "#ffffff",
                }}
              />
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>To:</span>
              <input
                type="date"
                max={today}
                value={loadingSheetTo}
                onChange={(e) => {
                  const val = e.target.value;
                  setLoadingSheetTo(val);
                  if (val && loadingSheetFrom && val < loadingSheetFrom) setLoadingSheetFrom(val);
                }}
                style={{
                  padding: "4px 8px",
                  borderRadius: 6,
                  border: "1px solid #cbd5e1",
                  fontSize: 13,
                  background: "#ffffff",
                }}
              />
            </div>

            {/* Quick Preset Buttons */}
            <div style={{ display: "flex", gap: 4 }}>
              <button
                type="button"
                onClick={() => {
                  setLoadingSheetFrom(defaultDate);
                  setLoadingSheetTo(defaultDate);
                }}
                style={{
                  padding: "4px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  borderRadius: 5,
                  border: "1px solid #cbd5e1",
                  background: loadingSheetFrom === defaultDate && loadingSheetTo === defaultDate ? "#0284c7" : "#ffffff",
                  color: loadingSheetFrom === defaultDate && loadingSheetTo === defaultDate ? "#ffffff" : "#475569",
                  cursor: "pointer",
                }}
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => {
                  const [y, m, d] = defaultDate.split("-").map(Number);
                  const prev = new Date(Date.UTC(y, m - 1, d));
                  prev.setUTCDate(prev.getUTCDate() - 1);
                  const prevStr = prev.toISOString().slice(0, 10);
                  setLoadingSheetFrom(prevStr);
                  setLoadingSheetTo(prevStr);
                }}
                style={{
                  padding: "4px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  borderRadius: 5,
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  cursor: "pointer",
                }}
              >
                Yesterday
              </button>
              <button
                type="button"
                onClick={() => {
                  const [y, m, d] = defaultDate.split("-").map(Number);
                  const past = new Date(Date.UTC(y, m - 1, d));
                  past.setUTCDate(past.getUTCDate() - 7);
                  setLoadingSheetFrom(past.toISOString().slice(0, 10));
                  setLoadingSheetTo(defaultDate);
                }}
                style={{
                  padding: "4px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  borderRadius: 5,
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  cursor: "pointer",
                }}
              >
                Last 7 Days
              </button>
              <button
                type="button"
                onClick={() => {
                  setLoadingSheetFrom("");
                  setLoadingSheetTo("");
                }}
                style={{
                  padding: "4px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  borderRadius: 5,
                  border: "1px solid #cbd5e1",
                  background: !loadingSheetFrom && !loadingSheetTo ? "#0284c7" : "#ffffff",
                  color: !loadingSheetFrom && !loadingSheetTo ? "#ffffff" : "#475569",
                  cursor: "pointer",
                }}
              >
                All Dates
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Quick Metrics Banner */}
      <div
        className="no-print"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: 12,
          marginBottom: 20,
          padding: 14,
          background: "#f8fafc",
          border: "1px solid #e2e8f0",
          borderRadius: 12,
        }}
      >
        <div>
          <small style={{ color: "#64748b", textTransform: "uppercase", fontSize: 11, fontWeight: 700 }}>
            Selected Bills
          </small>
          <div style={{ fontSize: 20, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>
            {selectedBillIds.length}{" "}
            <span style={{ fontSize: 12, fontWeight: 500, color: "#64748b" }}>of {loadingBills.length}</span>
          </div>
        </div>

        <div>
          <small style={{ color: "#64748b", textTransform: "uppercase", fontSize: 11, fontWeight: 700 }}>
            Unique Products
          </small>
          <div style={{ fontSize: 20, fontWeight: 800, color: "#0284c7", marginTop: 2 }}>
            {aggregatedProducts.length} items
          </div>
        </div>

        <div>
          <small style={{ color: "#64748b", textTransform: "uppercase", fontSize: 11, fontWeight: 700 }}>
            Total Billed Quantity
          </small>
          <div style={{ fontSize: 20, fontWeight: 800, color: "#16a34a", marginTop: 2 }}>
            {totalLoadedQty.toString()}
          </div>
        </div>

        <div>
          <small style={{ color: "#64748b", textTransform: "uppercase", fontSize: 11, fontWeight: 700 }}>
            Total Billed Value
          </small>
          <div style={{ fontSize: 20, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>
            {rupees(totalLoadedAmount.toString())}
          </div>
        </div>
      </div>

      {/* Main 2-Column Split: Bills on Left, Products on Right */}
      <div
        className="loading-sheet-grid"
        style={{ gridTemplateColumns: billsSelectorCollapsed ? "52px 1fr" : undefined }}
      >
        {/* LEFT COLUMN: BILL SELECTOR */}
        {billsSelectorCollapsed ? (
          <div
            className="no-print"
            onClick={() => setBillsSelectorCollapsed(false)}
            title="Click to expand Bills selector"
            style={{
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: 12,
              padding: "14px 6px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 12,
              cursor: "pointer",
              userSelect: "none",
              transition: "all 0.15s ease",
              minHeight: "420px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
            }}
          >
            <button
              type="button"
              className="sidebar-toggle-btn"
              onClick={(e) => {
                e.stopPropagation();
                setBillsSelectorCollapsed(false);
              }}
              title="Expand bills selector"
              style={{
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                borderRadius: 8,
                padding: "6px",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#0f172a",
              }}
            >
              <PanelLeftOpen size={16} />
            </button>

            <div
              style={{
                background: "#eff6ff",
                color: "#1d4ed8",
                fontSize: 11,
                fontWeight: 700,
                padding: "3px 6px",
                borderRadius: 6,
                border: "1px solid #bfdbfe",
              }}
              title={`${selectedBillIds.length} bills selected`}
            >
              {selectedBillIds.length}
            </div>

            <div
              style={{
                writingMode: "vertical-rl",
                textOrientation: "mixed",
                transform: "rotate(180deg)",
                fontSize: 11,
                fontWeight: 700,
                color: "#64748b",
                letterSpacing: "0.8px",
                textTransform: "uppercase",
                marginTop: 8,
                whiteSpace: "nowrap",
              }}
            >
              Bills ({selectedBillIds.length}/{loadingBills.length})
            </div>
          </div>
        ) : (
          <div
            className="no-print"
            style={{
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: 12,
              padding: "16px",
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15, color: "#0f172a", fontWeight: 700 }}>
                  Select Bills ({loadingBills.length})
                </h3>
                <small style={{ color: "#64748b" }}>Choose bills to aggregate</small>
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <Button
                  className="secondary"
                  type="button"
                  onClick={toggleAllBills}
                  style={{ fontSize: 11, padding: "4px 8px" }}
                >
                  {selectedBillIds.length === loadingBills.length && loadingBills.length > 0
                    ? "Deselect All"
                    : "Select All"}
                </Button>
                {selectedBillIds.length > 0 && (
                  <Button
                    className="secondary"
                    type="button"
                    onClick={() => {
                      setHasManuallySelectedBills(true);
                      setSelectedBillIds([]);
                    }}
                    style={{ fontSize: 11, padding: "4px 8px", color: "#dc2626" }}
                  >
                    Clear
                  </Button>
                )}
                <button
                  type="button"
                  onClick={() => setBillsSelectorCollapsed(true)}
                  title="Collapse bill selector to rail"
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #cbd5e1",
                    borderRadius: 6,
                    padding: "4px 6px",
                    display: "flex",
                    alignItems: "center",
                    cursor: "pointer",
                    color: "#475569",
                  }}
                >
                  <PanelLeftClose size={15} />
                </button>
              </div>
            </div>

            {/* Bill Search & Reversed Filter */}
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ position: "relative" }}>
                <Search
                  size={14}
                  style={{
                    position: "absolute",
                    left: 10,
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: "#94a3b8",
                  }}
                />
                <input
                  type="text"
                  placeholder="Search bill #, customer, or salesman..."
                  value={loadingSheetBillSearch}
                  onChange={(e) => setLoadingSheetBillSearch(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "7px 10px 7px 32px",
                    borderRadius: 8,
                    border: "1px solid #cbd5e1",
                    fontSize: 12,
                    boxSizing: "border-box",
                  }}
                />
              </div>

              {reversedBillsCount > 0 && (
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 11,
                    color: "#64748b",
                    cursor: "pointer",
                    userSelect: "none",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={showReversedBills}
                    onChange={(e) => setShowReversedBills(e.target.checked)}
                    style={{ width: 14, height: 14, cursor: "pointer" }}
                  />
                  <span>
                    Include {reversedBillsCount} reversed {reversedBillsCount === 1 ? "bill" : "bills"}
                  </span>
                </label>
              )}
            </div>

            {/* Scrollable Bills List */}
            <div
              style={{
                maxHeight: "560px",
                overflowY: "auto",
                border: "1px solid #f1f5f9",
                borderRadius: 8,
                display: "flex",
                flexDirection: "column",
                gap: 4,
                padding: 4,
              }}
            >
              {billsQuery.isLoading ? (
                <div style={{ padding: 20, textAlign: "center", color: "#64748b", fontSize: 13 }}>
                  Loading bills…
                </div>
              ) : loadingBills.length === 0 ? (
                <div style={{ padding: 24, textAlign: "center", color: "#94a3b8", fontSize: 13 }}>
                  No bills found for this selection.
                </div>
              ) : (
                loadingBills.map((b) => {
                  const bId = str(b.id);
                  const isSelected = selectedBillIds.includes(bId);
                  const bData = (b.data ?? {}) as Row;
                  const cName = str(bData.customerName || bData.customerRef || "Direct Customer");
                  const sName = str(b.salesman_name || "");
                  const linesCount = Number(b.lines_count ?? 0);
                  const qtyTotal = str(b.total_quantity ?? "");

                  return (
                    <div
                      key={bId}
                      onClick={() => toggleBill(bId)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: "10px 12px",
                        borderRadius: 8,
                        cursor: "pointer",
                        transition: "all 0.15s ease",
                        background: isSelected ? "#eff6ff" : "#ffffff",
                        border: isSelected ? "1.5px solid #3b82f6" : "1px solid #f1f5f9",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => { }}
                          style={{ cursor: "pointer", width: 16, height: 16 }}
                        />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <DocLink
                              id={bId}
                              number={str(b.number)}
                              onSelect={onSelect}
                              style={{
                                fontWeight: 700,
                                fontSize: 13,
                                color: isSelected ? "#1d4ed8" : "#2563eb",
                              }}
                            />
                            <span style={{ fontSize: 11, color: "#64748b" }}>· {dateLabel(b.business_date)}</span>
                            {b.reversed ? (
                              <span
                                style={{
                                  fontSize: 10,
                                  fontWeight: 700,
                                  color: "#dc2626",
                                  background: "#fee2e2",
                                  padding: "1px 5px",
                                  borderRadius: 4,
                                }}
                              >
                                REVERSED
                              </span>
                            ) : null}
                          </div>
                          <div
                            style={{
                              fontSize: 12,
                              color: "#475569",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {cName}
                            {loadingSheetScope === "all" && sName ? (
                              <span
                                style={{
                                  marginLeft: 6,
                                  fontSize: 10,
                                  fontWeight: 600,
                                  color: "#0369a1",
                                  background: "#e0f2fe",
                                  padding: "1px 5px",
                                  borderRadius: 4,
                                }}
                              >
                                {sName}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      <div style={{ textAlign: "right", flexShrink: 0, paddingLeft: 8 }}>
                        <div style={{ fontWeight: 700, fontSize: 13, color: "#0f172a" }}>
                          {rupees(b.amount)}
                        </div>
                        <div style={{ fontSize: 11, color: "#64748b" }}>
                          {linesCount} {linesCount === 1 ? "line" : "lines"}
                          {qtyTotal ? ` · ${qtyTotal} qty` : ""}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* RIGHT COLUMN: AGGREGATED PRODUCTS & STOCK VERIFICATION */}
        <div className="loading-sheet-print-container">
          {/* Top Controls & Action Buttons */}
          <div
            className="no-print"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 10,
              paddingBottom: 12,
              borderBottom: "1px solid #e2e8f0",
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: 16, color: "#0f172a", fontWeight: 700 }}>
                Aggregated Products to Verify ({aggregatedProducts.length})
              </h3>
              <small style={{ color: "#64748b" }}>
                Total dispatch requirements across {selectedBillIds.length} selected bills
              </small>
            </div>

            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <Button
                className="secondary"
                type="button"
                onClick={() => setBillsSelectorCollapsed((prev) => !prev)}
                style={{ fontSize: 12, padding: "6px 10px", display: "flex", alignItems: "center", gap: 5 }}
                title={billsSelectorCollapsed ? "Expand bills sidebar" : "Collapse bills to sidebar rail"}
              >
                {billsSelectorCollapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
                {billsSelectorCollapsed ? "Expand Bills" : "Collapse Bills"}
              </Button>
              <Button
                className="secondary"
                type="button"
                disabled={aggregatedProducts.length === 0}
                onClick={handleCopyList}
                style={{ fontSize: 12, padding: "6px 12px", display: "flex", alignItems: "center", gap: 6 }}
              >
                <Copy size={14} />
                {copyFeedback ? "✓ Copied Summary!" : "Copy Summary"}
              </Button>
              <Button
                className="secondary"
                type="button"
                disabled={aggregatedProducts.length === 0}
                onClick={handleExportCsv}
                style={{ fontSize: 12, padding: "6px 12px", display: "flex", alignItems: "center", gap: 6 }}
              >
                <Download size={14} />
                Export CSV
              </Button>
              <Button
                className="secondary"
                type="button"
                disabled={aggregatedProducts.length === 0}
                onClick={() => {
                  let styleEl = document.getElementById("dynamic-print-page-style") as HTMLStyleElement | null;
                  if (!styleEl) {
                    styleEl = document.createElement("style");
                    styleEl.id = "dynamic-print-page-style";
                    document.head.appendChild(styleEl);
                  }
                  styleEl.innerHTML = `@media print { @page { size: A4 portrait; margin: 6mm 8mm; } }`;
                  window.print();
                }}
                style={{ fontSize: 12, padding: "6px 12px", display: "flex", alignItems: "center", gap: 6 }}
              >
                <Printer size={14} />
                Print Sheet
              </Button>
            </div>
          </div>

          {selectedBillIds.length === 0 ? (
            <div
              style={{
                padding: "48px 20px",
                textAlign: "center",
                background: "#f8fafc",
                borderRadius: 10,
                border: "1px dashed #cbd5e1",
              }}
            >
              <Package size={36} style={{ color: "#94a3b8", marginBottom: 8 }} />
              <div style={{ fontSize: 15, fontWeight: 700, color: "#334155" }}>
                No Bills Selected
              </div>
              <p style={{ fontSize: 13, color: "#64748b", margin: "4px 0 0" }}>
                Select one or more bills on the left to calculate and verify aggregated products.
              </p>
            </div>
          ) : linesQuery.isLoading ? (
            <div style={{ padding: 40, textAlign: "center", color: "#64748b", fontSize: 14 }}>
              Fetching and combining product lines…
            </div>
          ) : linesQuery.isError ? (
            <div
              style={{
                padding: 30,
                textAlign: "center",
                color: "#dc2626",
                background: "#fef2f2",
                borderRadius: 10,
                border: "1px solid #fecaca",
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 14 }}>Failed to fetch bill products</div>
              <div style={{ fontSize: 12, marginTop: 4, color: "#7f1d1d" }}>
                {(linesQuery.error as Error)?.message || "Error communicating with server"}
              </div>
              <Button
                className="secondary"
                type="button"
                onClick={() => linesQuery.refetch()}
                style={{ marginTop: 12, fontSize: 12 }}
              >
                Retry
              </Button>
            </div>
          ) : aggregatedProducts.length === 0 ? (
            <div style={{ padding: 30, textAlign: "center", color: "#94a3b8", fontSize: 13 }}>
              The selected bills do not have any product lines recorded.
            </div>
          ) : (
            <>
              {/* PRINT-ONLY CLEAN HEADER */}
              <div className="print-only" style={{ marginBottom: 14 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "baseline",
                    borderBottom: "2px solid #0f172a",
                    paddingBottom: 8,
                    marginBottom: 8,
                  }}
                >
                  <div>
                    <h2 style={{ margin: 0, fontSize: 20, fontWeight: 800, color: "#0f172a" }}>
                      Stock Verification & Loading Sheet
                    </h2>
                    <div style={{ fontSize: 13, color: "#334155", marginTop: 3 }}>
                      Route / Salesman:{" "}
                      <strong>
                        {loadingSheetScope === "all"
                          ? "All Routes / Salesmen"
                          : str(salesmenList.find((s) => str(s.id) === selectedSalesmanId)?.name || "Salesman")}
                      </strong>
                    </div>
                  </div>
                  <div style={{ textAlign: "right", fontSize: 12, color: "#334155" }}>
                    <div>
                      Date:{" "}
                      <strong>
                        {!loadingSheetFrom && !loadingSheetTo
                          ? "All Dates"
                          : loadingSheetFrom === loadingSheetTo
                            ? loadingSheetFrom
                            : `${loadingSheetFrom || "Start"} to ${loadingSheetTo || "End"}`}
                      </strong>
                    </div>
                    <div>
                      Bills Included: <strong>{selectedBillIds.length}</strong>
                    </div>
                  </div>
                </div>
              </div>

              {/* STRUCTURED ITEMIZED BREAKDOWN TABLE */}
              <div
                className="loading-sheet-table-wrap"
                style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: 8 }}
              >
                <table className="ledger-table loading-sheet-table" style={{ width: "100%", fontSize: 13 }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", textAlign: "left" }}>
                      <th style={{ padding: "8px 10px", width: 40 }}>#</th>
                      <th style={{ padding: "8px 10px" }}>Product Name</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Billed Qty</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>MRP / Rate</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Total Value</th>
                      <th style={{ padding: "8px 10px", textAlign: "center" }}>In Bills</th>
                      <th style={{ padding: "8px 10px", textAlign: "center", width: 100 }}>
                        <span className="no-print">Verify</span>
                        <span className="print-only">Physical Count</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {aggregatedProducts.map((p, idx) => {
                      const isVerified = !!verifiedItems[p.id];
                      return (
                        <tr
                          key={p.id}
                          style={{
                            borderBottom: "1px solid #f1f5f9",
                            background: isVerified ? "#f0fdf4" : idx % 2 === 0 ? "#ffffff" : "#fbfcfe",
                          }}
                        >
                          <td style={{ padding: "8px 10px", color: "#94a3b8", fontSize: 11 }}>
                            {idx + 1}
                          </td>
                          <td style={{ padding: "8px 10px", fontWeight: 600, color: "#0f172a" }}>
                            {p.name}
                            {p.code ? (
                              <small style={{ color: "#64748b", marginLeft: 6 }}>({p.code})</small>
                            ) : null}
                          </td>
                          <td
                            style={{
                              padding: "8px 10px",
                              textAlign: "right",
                              fontWeight: 800,
                              color: "#0369a1",
                            }}
                          >
                            <div>{p.quantity.toString()} {p.unit}</div>
                            {p.returnedQuantity.gt(0) && (
                              <div style={{ fontSize: 10, fontWeight: 600, color: "#d97706" }}>
                                ({p.grossQuantity.toString()} billed - {p.returnedQuantity.toString()} ret)
                              </div>
                            )}
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right" }}>
                            {rupees(p.rate)}
                          </td>
                          <td
                            style={{
                              padding: "8px 10px",
                              textAlign: "right",
                              fontWeight: 700,
                              color: "#0f172a",
                            }}
                          >
                            {rupees(p.amount.toFixed(2))}
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "center" }}>
                            <span
                              style={{
                                background: "#f1f5f9",
                                color: "#334155",
                                fontSize: 11,
                                fontWeight: 700,
                                padding: "2px 7px",
                                borderRadius: 10,
                              }}
                              title={p.billNumbers.join(", ")}
                            >
                              {p.billNumbers.length} {p.billNumbers.length === 1 ? "bill" : "bills"}
                            </span>
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "center" }}>
                            {/* Screen View: Clickable Checkbox */}
                            <div className="no-print">
                              <label
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                  cursor: "pointer",
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={isVerified}
                                  onChange={() => toggleVerified(p.id)}
                                  style={{ width: 16, height: 16, cursor: "pointer" }}
                                />
                                {isVerified && (
                                  <span style={{ fontSize: 11, fontWeight: 700, color: "#16a34a" }}>
                                    ✓
                                  </span>
                                )}
                              </label>
                            </div>
                            {/* Print View: Physical count box to write on paper */}
                            <div
                              className="print-only"
                              style={{
                                border: "1px dashed #64748b",
                                width: 55,
                                height: 20,
                                margin: "0 auto",
                              }}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1", fontWeight: 800 }}>
                      <td colSpan={2} style={{ padding: "10px", color: "#0f172a" }}>
                        Total ({aggregatedProducts.length} items)
                      </td>
                      <td style={{ padding: "10px", textAlign: "right", color: "#0369a1", fontSize: 14 }}>
                        {totalLoadedQty.toString()}
                      </td>
                      <td style={{ padding: "10px" }} />
                      <td style={{ padding: "10px", textAlign: "right", color: "#0f172a", fontSize: 14 }}>
                        {rupees(totalLoadedAmount.toFixed(2))}
                      </td>
                      <td style={{ padding: "10px", textAlign: "center", fontSize: 12, color: "#64748b" }}>
                        {selectedBillIds.length} bills
                      </td>
                      <td style={{ padding: "10px" }} />
                    </tr>
                  </tfoot>
                </table>
              </div>

              {/* Print-Only Signature Section */}
              <div
                className="print-only"
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  marginTop: 40,
                  paddingTop: 16,
                  borderTop: "1px solid #cbd5e1",
                  fontSize: 12,
                }}
              >
                <div>
                  <div>Godown / Warehouse In-Charge: _______________________</div>
                </div>
                <div>
                  <div>Salesman / Vehicle Driver: _______________________</div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

interface DayLedgerItem {
  id: string;
  no: string;
  time: string;
  created_at?: string;
  division?: "Cigarettes" | "Foods" | "Sony" | "Others";
  category?: "expense" | "salary" | "deposit" | "refund" | "other";
  method?: "cash" | "online";
  party: string;
  amount: string;
  note: string;
}

export function DailyDayLedgerReport({
  masters,
  onSelect,
  defaultDate,
}: {
  masters: Row;
  onSelect?: (id: string) => void;
  defaultDate: string;
}) {
  const qc = useQueryClient();
  const [selectedDate, setSelectedDate] = useState(defaultDate);
  const [copyFeedback, setCopyFeedback] = useState(false);
  const [isClosingOpen, setIsClosingOpen] = useState(false);
  const [closeCounts, setCloseCounts] = useState<Record<string, string>>({});
  const [closeReasons, setCloseReasons] = useState<Record<string, string>>({});
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeError, setCloseError] = useState("");
  const [closeSuccess, setCloseSuccess] = useState("");
  const [showInflowItems, setShowInflowItems] = useState(true);
  const [showOutflowItems, setShowOutflowItems] = useState(true);
  const [inflowSortOrder, setInflowSortOrder] = useState<"asc" | "desc">("asc");
  const [outflowSortOrder, setOutflowSortOrder] = useState<"asc" | "desc">("asc");

  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
  }).format(new Date());

  useEffect(() => {
    if (defaultDate) setSelectedDate(defaultDate);
  }, [defaultDate]);

  useEffect(() => {
    if (!closeSuccess) return;
    const timer = setTimeout(() => setCloseSuccess(""), 6000);
    return () => clearTimeout(timer);
  }, [closeSuccess]);

  useEffect(() => {
    setCloseSuccess("");
    setCloseError("");
  }, [selectedDate]);

  const q = useQuery<any>({
    queryKey: ["day-ledger", selectedDate],
    queryFn: async () => {
      const res = await api<Row>(`reports/day_ledger?date=${selectedDate}`, rowSchema);
      return res;
    },
  });

  const d = q.data;

  const sortedInflowItems = useMemo(() => {
    if (!d?.inflow_items) return [];
    return [...d.inflow_items].sort((a: DayLedgerItem, b: DayLedgerItem) => {
      const tA = a.created_at || a.time || "";
      const tB = b.created_at || b.time || "";
      return inflowSortOrder === "asc" ? tA.localeCompare(tB) : tB.localeCompare(tA);
    });
  }, [d?.inflow_items, inflowSortOrder]);

  const sortedOutflowItems = useMemo(() => {
    if (!d?.outflow_items) return [];
    return [...d.outflow_items].sort((a: DayLedgerItem, b: DayLedgerItem) => {
      const tA = a.created_at || a.time || "";
      const tB = b.created_at || b.time || "";
      return outflowSortOrder === "asc" ? tA.localeCompare(tB) : tB.localeCompare(tA);
    });
  }, [d?.outflow_items, outflowSortOrder]);

  const stepDate = (currentDateStr: string, days: number) => {
    const [y, m, day] = currentDateStr.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, day));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  };

  const activeCashAccounts = arr(masters.accounts).filter(
    (a) =>
      a.active !== false &&
      a.type === "cash" &&
      !str(a.name).toLowerCase().includes("mudhasir") &&
      !str(a.name).toLowerCase().includes("mubashir") &&
      !str(a.holder).toLowerCase().includes("mudhasir") &&
      !str(a.holder).toLowerCase().includes("mubashir"),
  );

  const accountsToClose = (d?.accounts_summary && d.accounts_summary.length > 0)
    ? d.accounts_summary
    : activeCashAccounts.map((a) => ({
      account_id: str(a.id),
      account_name: str(a.name),
      holder: str(a.holder),
      expected: d?.cash_summary?.expected ?? "0.00",
    }));

  const handleOpenCloseModal = () => {
    setCloseError("");
    setCloseSuccess("");
    const initialCounts: Record<string, string> = {};
    for (const acc of accountsToClose) {
      initialCounts[acc.account_id] = acc.expected;
    }
    setCloseCounts(initialCounts);
    setCloseReasons({});
    setIsClosingOpen(true);
  };

  const handleCloseDay = async (e: React.FormEvent) => {
    e.preventDefault();
    setCloseBusy(true);
    setCloseError("");
    setCloseSuccess("");
    try {
      for (const acc of accountsToClose) {
        const id = acc.account_id;
        const countedStr = (closeCounts[id] ?? "").replace(/,/g, "").trim();
        if (!countedStr) {
          throw new Error(`Please enter counted cash for ${acc.account_name}`);
        }
        if (!/^\d+(?:\.\d{1,2})?$/.test(countedStr)) {
          throw new Error(`Please enter a valid non-negative amount for ${acc.account_name} (up to 2 decimals).`);
        }
        const expectedCents = parseCents(acc.expected);
        const countedCents = parseCents(countedStr);
        const diffCents = countedCents - expectedCents;
        if (diffCents !== 0n && (closeReasons[id] ?? "").trim().length < 3) {
          throw new Error(`Explanation is required (at least 3 characters) for difference in ${acc.account_name}.`);
        }
      }
      const payload = {
        date: selectedDate,
        counts: accountsToClose.map((acc: any) => {
          const id = acc.account_id;
          const countedCents = parseCents(closeCounts[id] ?? "");
          return {
            accountId: id,
            counted: formatCents(countedCents),
            reason: (closeReasons[id] ?? "").trim(),
          };
        }),
      };
      await api("commands/close", commandResult, payload, "POST", crypto.randomUUID());
      setCloseSuccess(`Day ${selectedDate} closed successfully.`);
      setIsClosingOpen(false);
      await qc.invalidateQueries({ queryKey: ["day-ledger"] });
      await qc.invalidateQueries({ queryKey: ["report"] });
      await qc.invalidateQueries({ queryKey: ["unclosed_check"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    } catch (err: unknown) {
      setCloseError(err instanceof Error ? err.message : String(err));
    } finally {
      setCloseBusy(false);
    }
  };

  const handleCopyWhatsApp = () => {
    if (!d) return;
    const lines = [
      `📊 *ANNAPURNA DAY BOOK — ${dateLabel(d.date)}*`,
      `───────────────────────────`,
      `💵 *CASH DRAWER RECONCILIATION:*`,
      `  • Opening Cash: ₹${d.cash_summary?.opening ?? "0.00"}`,
      `  • (+) Cash Collected: ₹${d.cash_summary?.inflows ?? "0.00"}`,
      `  • (-) Cash Outflows: ₹${d.cash_summary?.outflows ?? "0.00"}`,
      `  • (-) Cash to Bank: ₹${d.cash_summary?.bank_deposits ?? "0.00"}`,
      `  • (=) Expected Cash: ₹${d.cash_summary?.expected ?? "0.00"}`,
      `  • Status: ${d.is_closed ? `✅ CLOSED (Counted: ₹${d.cash_summary?.counted ?? d.cash_summary?.expected}${d.cash_summary?.difference && d.cash_summary?.difference !== "0.00" ? `, Diff: ₹${d.cash_summary?.difference}` : ""})` : "🟡 OPEN"}`,
      ``,
      `📦 *COLLECTIONS BREAKDOWN:*`,
      `  • Cigarettes: Cash ₹${d.collections_summary?.cigarettes_cash ?? "0.00"} | UPI ₹${d.collections_summary?.cigarettes_online ?? "0.00"}`,
      `  • Foods: Cash ₹${d.collections_summary?.foods_cash ?? "0.00"} | UPI ₹${d.collections_summary?.foods_online ?? "0.00"}`,
      `  • Sony: Cash ₹${d.collections_summary?.sony_cash ?? "0.00"} | UPI ₹${d.collections_summary?.sony_online ?? "0.00"}`,
      `  • Others: Cash ₹${d.collections_summary?.others_cash ?? "0.00"} | UPI ₹${d.collections_summary?.others_online ?? "0.00"}`,
      `  ─────────────────────────`,
      `  💰 *Total Cash In:* ₹${d.collections_summary?.total_cash ?? "0.00"}`,
      `  📱 *Total UPI In:* ₹${d.collections_summary?.total_online ?? "0.00"}`,
      ``,
      `📉 *OUTFLOWS:*`,
      `  • Expenses: ₹${d.outflows_summary?.expenses_cash ?? "0.00"}${d.outflows_summary?.expenses_bank && d.outflows_summary.expenses_bank !== "0.00" ? ` (Bank: ₹${d.outflows_summary.expenses_bank})` : ""}`,
      `  • Staff Wages & Advances: ₹${d.outflows_summary?.salaries_cash ?? "0.00"}${d.outflows_summary?.salaries_bank && d.outflows_summary.salaries_bank !== "0.00" ? ` (Bank: ₹${d.outflows_summary.salaries_bank})` : ""}`,
      `  • Cash to Bank: ₹${d.outflows_summary?.deposits_cash ?? "0.00"}`,
      `  • Total Cash Spent: ₹${d.outflows_summary?.total_cash_outflows ?? "0.00"}`,
      ``,
      `📈 *SALES (BILLS):*`,
      `  • Gross Billed: ₹${d.sales_summary?.gross_billed ?? "0.00"}`,
      `  • Returns: ₹${d.sales_summary?.returns ?? "0.00"}`,
      `  • Net Sales: ₹${d.sales_summary?.net_sales ?? "0.00"}`,
      `───────────────────────────`,
      d.integrity?.balanced ? `🟢 Double-Entry Integrity: 100% Verified (${d.integrity?.doc_count ?? 0} docs)` : `⚠️ Integrity Alert: Review daily transactions`,
    ];
    navigator.clipboard.writeText(lines.join("\n"));
    setCopyFeedback(true);
    setTimeout(() => setCopyFeedback(false), 3000);
  };

  return (
    <section className="panel day-ledger-container" style={{ marginTop: 6, borderRadius: 16 }}>
      {/* Top Header & Date Navigation */}
      <div
        className="no-print"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 16,
          paddingBottom: 16,
          borderBottom: "1px solid #e7e5e4",
          marginBottom: 20,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Button
              className="secondary"
              style={{ padding: "6px 10px", fontSize: 13 }}
              onClick={() => setSelectedDate((prev) => stepDate(prev, -1))}
              title="Previous Day"
            >
              <ArrowLeft size={14} /> Prev
            </Button>
            <input
              type="date"
              value={selectedDate}
              max={today}
              onChange={(e) => setSelectedDate(e.target.value)}
              style={{
                fontSize: 14,
                padding: "6px 12px",
                borderRadius: 8,
                border: "1px solid #cbd5e1",
                fontWeight: 600,
                background: "#ffffff",
              }}
            />
            <Button
              className="secondary"
              style={{ padding: "6px 10px", fontSize: 13 }}
              disabled={selectedDate >= today}
              onClick={() => setSelectedDate((prev) => stepDate(prev, 1))}
              title="Next Day"
            >
              Next <ArrowRight size={14} />
            </Button>
            {selectedDate !== today && (
              <Button
                className="secondary"
                style={{ padding: "6px 12px", fontSize: 13, background: "#f1f5f9" }}
                onClick={() => setSelectedDate(today)}
              >
                Today
              </Button>
            )}
          </div>
          <span style={{ fontSize: 15, fontWeight: 700, color: "#1e293b", marginLeft: 4 }}>
            {dateLabel(selectedDate)}
          </span>
        </div>

        {/* Action Buttons */}
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Button
            className="secondary"
            onClick={handleCopyWhatsApp}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              fontSize: 13,
              padding: "7px 14px",
              background: copyFeedback ? "#ecfdf5" : "#ffffff",
              borderColor: copyFeedback ? "#10b981" : "#cbd5e1",
              color: copyFeedback ? "#065f46" : "#334155",
            }}
          >
            {copyFeedback ? <Check size={16} /> : <Share2 size={16} />}
            <span>{copyFeedback ? "Copied to Clipboard!" : "Copy WhatsApp Summary"}</span>
          </Button>

          <Button
            className="secondary"
            onClick={() => window.print()}
            style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, padding: "7px 14px" }}
          >
            <Printer size={16} />
            <span>Print Day Sheet</span>
          </Button>

          {d && !d.is_closed && selectedDate <= today && (
            <Button
              className="primary"
              onClick={handleOpenCloseModal}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 13,
                padding: "7px 16px",
                background: "#0f766e",
                borderColor: "#0d9488",
              }}
            >
              <Lock size={15} />
              <span>Close Cash Day</span>
            </Button>
          )}
        </div>
      </div>

      {closeSuccess && (
        <div
          className="notice success"
          role="status"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "10px 16px",
            borderRadius: 8,
            marginBottom: 16,
            fontSize: 14,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <CheckCircle2 size={16} />
            <span>{closeSuccess}</span>
          </div>
          <button
            type="button"
            onClick={() => setCloseSuccess("")}
            style={{
              background: "none",
              border: "none",
              cursor: "pointer",
              color: "inherit",
              padding: 2,
              display: "flex",
              alignItems: "center",
            }}
            aria-label="Dismiss message"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {q.isLoading ? (
        <p style={{ padding: "32px 0", textAlign: "center", color: "#64748b" }}>Loading Day Ledger for {dateLabel(selectedDate)}…</p>
      ) : q.isError ? (
        <p role="alert" className="error" style={{ margin: "20px 0" }}>{str(q.error?.message)}</p>
      ) : d ? (
        <div className="day-ledger-printable">
          {/* Printable Header */}
          <div className="print-only" style={{ marginBottom: 16 }}>
            <h1 style={{ fontSize: 20, margin: 0 }}>ANNAPURNA TRADING — DAILY DAY BOOK & CLOSING LEDGER</h1>
            <p style={{ margin: "4px 0 0", fontSize: 13, color: "#64748b" }}>Business Date: {dateLabel(selectedDate)}</p>
          </div>

          {/* Top Cash Formula Banner */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
              gap: 12,
              marginBottom: 20,
            }}
          >
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 10, padding: "12px 14px" }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: 0.5 }}>Opening Cash</div>
              <div style={{ fontSize: 20, fontWeight: 800, color: "#0f172a", marginTop: 4 }}>{rupees(d.cash_summary?.opening ?? "0.00")}</div>
              <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 2 }}>Morning till balance</div>
            </div>

            <div style={{ background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: 10, padding: "12px 14px" }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#166534", textTransform: "uppercase", letterSpacing: 0.5 }}>(+) Cash Inflows</div>
              <div style={{ fontSize: 20, fontWeight: 800, color: "#15803d", marginTop: 4 }}>+{rupees(d.cash_summary?.inflows ?? "0.00")}</div>
              <div style={{ fontSize: 11, color: "#16a34a", marginTop: 2 }}>Collections received</div>
            </div>

            <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 10, padding: "12px 14px" }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#991b1b", textTransform: "uppercase", letterSpacing: 0.5 }}>(-) Cash Outflows</div>
              <div style={{ fontSize: 20, fontWeight: 800, color: "#b91c1c", marginTop: 4 }}>-{rupees(d.cash_summary?.outflows ?? "0.00")}</div>
              <div style={{ fontSize: 11, color: "#dc2626", marginTop: 2 }}>Expenses & salaries</div>
            </div>

            <div style={{ background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 10, padding: "12px 14px" }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#9a3412", textTransform: "uppercase", letterSpacing: 0.5 }}>(-) Bank Deposits</div>
              <div style={{ fontSize: 20, fontWeight: 800, color: "#c2410c", marginTop: 4 }}>-{rupees(d.cash_summary?.bank_deposits ?? "0.00")}</div>
              <div style={{ fontSize: 11, color: "#ea580c", marginTop: 2 }}>Cash sent to bank</div>
            </div>

            <div style={{ background: "#f0fdfa", border: "2px solid #0d9488", borderRadius: 10, padding: "12px 14px" }}>
              <div style={{ fontSize: 11, fontWeight: 800, color: "#0f766e", textTransform: "uppercase", letterSpacing: 0.5 }}>(=) Expected Cash</div>
              <div style={{ fontSize: 22, fontWeight: 900, color: "#0f766e", marginTop: 4 }}>{rupees(d.cash_summary?.expected ?? "0.00")}</div>
              <div style={{ fontSize: 11, color: "#0d9488", marginTop: 2 }}>Drawer closing balance</div>
            </div>

            <div
              style={{
                background: d.is_closed ? "#ecfdf5" : "#fffbeb",
                border: `1px solid ${d.is_closed ? "#a7f3d0" : "#fde68a"}`,
                borderRadius: 10,
                padding: "12px 14px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    display: "inline-block",
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    background: d.is_closed ? "#10b981" : "#f59e0b",
                  }}
                />
                <strong style={{ fontSize: 12, color: d.is_closed ? "#065f46" : "#92400e", textTransform: "uppercase" }}>
                  {d.is_closed ? "DAY CLOSED" : "DAY OPEN"}
                </strong>
              </div>
              {d.is_closed ? (
                <div style={{ fontSize: 12, color: "#047857", marginTop: 4 }}>
                  Counted: <b>{rupees(d.cash_summary?.counted ?? d.cash_summary?.expected)}</b>
                  {d.cash_summary?.difference && d.cash_summary?.difference !== "0.00" && (
                    <span style={{ color: "#b91c1c", marginLeft: 4 }}>
                      (Diff: {rupees(d.cash_summary.difference)})
                    </span>
                  )}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "#b45309", marginTop: 4 }}>
                  Physical note count pending
                </div>
              )}
            </div>
          </div>

          {/* Double-Entry Integrity Strip */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 12,
              padding: "10px 16px",
              background: d.integrity?.balanced ? "#f8fafc" : "#fef2f2",
              border: `1px solid ${d.integrity?.balanced ? "#e2e8f0" : "#fecaca"}`,
              borderRadius: 8,
              marginBottom: 20,
              fontSize: 13,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {d.integrity?.balanced ? (
                <ShieldCheck size={18} style={{ color: "#10b981" }} />
              ) : (
                <AlertCircle size={18} style={{ color: "#ef4444" }} />
              )}
              <span style={{ fontWeight: 600, color: d.integrity?.balanced ? "#334155" : "#b91c1c" }}>
                {d.integrity?.balanced
                  ? `Double-Entry Ledger Integrity: 100% Balanced (${d.integrity?.doc_count ?? 0} transactions on this date)`
                  : `Ledger Discrepancy Alert: Debits do not equal Credits on ${dateLabel(selectedDate)}`}
              </span>
            </div>
            <div style={{ fontSize: 12, color: "#64748b" }}>
              Total Debits: <b>{rupees(d.integrity?.total_debits ?? "0.00")}</b> · Total Credits: <b>{rupees(d.integrity?.total_credits ?? "0.00")}</b>
            </div>
          </div>

          {/* Revenue & Sales Headline Mini-Bar */}
          <div
            style={{
              display: "flex",
              gap: 16,
              flexWrap: "wrap",
              padding: "12px 18px",
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: 10,
              marginBottom: 24,
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
              <div>
                <span style={{ fontSize: 12, color: "#64748b" }}>Gross Billed Sales: </span>
                <strong style={{ fontSize: 14, color: "#1e293b" }}>{rupees(d.sales_summary?.gross_billed ?? "0.00")}</strong>
              </div>
              <div>
                <span style={{ fontSize: 12, color: "#64748b" }}>Sales Returns: </span>
                <strong style={{ fontSize: 14, color: "#b91c1c" }}>-{rupees(d.sales_summary?.returns ?? "0.00")}</strong>
              </div>
              <div>
                <span style={{ fontSize: 12, color: "#64748b" }}>Net Daily Sales: </span>
                <strong style={{ fontSize: 15, color: "#0f766e" }}>{rupees(d.sales_summary?.net_sales ?? "0.00")}</strong>
              </div>
            </div>

            <div style={{ fontSize: 12, color: "#64748b" }}>
              Digital / UPI Collections Today: <strong style={{ color: "#2563eb" }}>{rupees(d.collections_summary?.total_online ?? "0.00")}</strong> (in bank accounts)
            </div>
          </div>

          {/* TWO-COLUMN INFLOWS VS OUTFLOWS LEDGER */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(420px, 1fr))",
              gap: 20,
              alignItems: "start",
              marginBottom: 30,
            }}
          >
            {/* LEFT COLUMN: INFLOWS & COLLECTIONS */}
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: 12, overflow: "hidden" }}>
              <div
                style={{
                  background: "#f0fdf4",
                  padding: "14px 18px",
                  borderBottom: "1px solid #bbf7d0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <div>
                  <h3 style={{ margin: 0, fontSize: 15, color: "#166534", display: "flex", alignItems: "center", gap: 8 }}>
                    🟢 MONEY IN (COLLECTIONS & RECEIPTS)
                  </h3>
                  <small style={{ color: "#15803d", fontSize: 12 }}>Cash & Online collections across divisions</small>
                </div>
                <div style={{ textAlign: "right" }}>
                  <div style={{ fontSize: 16, fontWeight: 800, color: "#15803d" }}>
                    {rupees(new Decimal(d.collections_summary?.total_cash ?? "0").plus(new Decimal(d.collections_summary?.total_online ?? "0")).toFixed(2))}
                  </div>
                  <small style={{ fontSize: 11, color: "#166534" }}>
                    Cash: {rupees(d.collections_summary?.total_cash ?? "0")} · UPI: {rupees(d.collections_summary?.total_online ?? "0")}
                  </small>
                </div>
              </div>

              {/* Divisional Summary Cards */}
              <div style={{ padding: "14px 18px", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, background: "#fafaf9", borderBottom: "1px solid #f5f5f4" }}>
                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>🚬 Cigarettes (Retail & Mudashir)</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#1c1917", marginTop: 2 }}>
                    Cash: {rupees(d.collections_summary?.cigarettes_cash ?? "0.00")}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>UPI: {rupees(d.collections_summary?.cigarettes_online ?? "0.00")}</div>
                </div>

                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>🍬 Foods Division</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#1c1917", marginTop: 2 }}>
                    Cash: {rupees(d.collections_summary?.foods_cash ?? "0.00")}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>UPI: {rupees(d.collections_summary?.foods_online ?? "0.00")}</div>
                </div>

                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>📺 Sony Division</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#1c1917", marginTop: 2 }}>
                    Cash: {rupees(d.collections_summary?.sony_cash ?? "0.00")}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>UPI: {rupees(d.collections_summary?.sony_online ?? "0.00")}</div>
                </div>

                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>💼 Others & Recoveries</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#1c1917", marginTop: 2 }}>
                    Cash: {rupees(d.collections_summary?.others_cash ?? "0.00")}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>UPI: {rupees(d.collections_summary?.others_online ?? "0.00")}</div>
                </div>
              </div>

              {/* Itemized Inflow List */}
              <div style={{ padding: "12px 18px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, flexWrap: "wrap", gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>
                    Itemized Inflow Vouchers ({sortedInflowItems.length})
                  </span>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => setInflowSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
                      style={{
                        background: "#f1f5f9",
                        border: "1px solid #cbd5e1",
                        borderRadius: 6,
                        color: "#334155",
                        fontSize: 11,
                        padding: "2px 8px",
                        cursor: "pointer",
                        fontWeight: 600,
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                      title="Click to toggle sorting based on time"
                    >
                      <span>Time: {inflowSortOrder === "asc" ? "Morning first (AM → PM) ↑" : "Latest first (PM → AM) ↓"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowInflowItems(!showInflowItems)}
                      style={{ background: "none", border: "none", color: "#0f766e", fontSize: 12, cursor: "pointer", fontWeight: 600 }}
                    >
                      {showInflowItems ? "Hide list" : "Show list"}
                    </button>
                  </div>
                </div>

                {showInflowItems && (
                  <div style={{ maxHeight: 360, overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: 8 }}>
                    {sortedInflowItems.length > 0 ? (
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#64748b" }}>
                            <th
                              style={{ padding: "6px 8px", textAlign: "left", cursor: "pointer", userSelect: "none" }}
                              onClick={() => setInflowSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
                              title="Click to sort based on time"
                            >
                              Doc # & Time {inflowSortOrder === "asc" ? "↑" : "↓"}
                            </th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Party / Route</th>
                            <th style={{ padding: "6px 8px", textAlign: "center" }}>Type</th>
                            <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sortedInflowItems.map((item: DayLedgerItem) => (
                            <tr key={item.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px 8px" }}>
                                {onSelect ? (
                                  <button
                                    type="button"
                                    onClick={() => onSelect(item.id)}
                                    style={{ background: "none", border: "none", padding: 0, color: "#0284c7", fontWeight: 600, cursor: "pointer", fontSize: 12 }}
                                  >
                                    {item.no}
                                  </button>
                                ) : (
                                  <span style={{ fontWeight: 600 }}>{item.no}</span>
                                )}
                                <div style={{ fontSize: 10, color: "#94a3b8" }}>{item.time}</div>
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <div style={{ fontWeight: 600, color: "#1e293b" }}>{item.party}</div>
                                {item.note && <div style={{ fontSize: 11, color: "#64748b" }}>{item.note}</div>}
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "center" }}>
                                <span
                                  style={{
                                    display: "inline-block",
                                    padding: "2px 6px",
                                    borderRadius: 4,
                                    fontSize: 10,
                                    fontWeight: 700,
                                    background: item.method === "cash" ? "#ecfdf5" : "#eff6ff",
                                    color: item.method === "cash" ? "#065f46" : "#1d4ed8",
                                  }}
                                >
                                  {item.method === "cash" ? "CASH" : "ONLINE"}
                                </span>
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, color: "#166534" }}>
                                {rupees(item.amount)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p style={{ padding: 16, textAlign: "center", color: "#94a3b8", fontSize: 12 }}>No collections recorded on this date.</p>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT COLUMN: OUTFLOWS & DISBURSEMENTS */}
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: 12, overflow: "hidden" }}>
              <div
                style={{
                  background: "#fef2f2",
                  padding: "14px 18px",
                  borderBottom: "1px solid #fecaca",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <div>
                  <h3 style={{ margin: 0, fontSize: 15, color: "#991b1b", display: "flex", alignItems: "center", gap: 8 }}>
                    🔴 MONEY OUT (DISBURSEMENTS & BANKING)
                  </h3>
                  <small style={{ color: "#b91c1c", fontSize: 12 }}>Expenses, staff payouts & cash deposited to bank</small>
                </div>
                <div style={{ textAlign: "right" }}>
                  <div style={{ fontSize: 16, fontWeight: 800, color: "#b91c1c" }}>
                    {rupees(d.outflows_summary?.total_cash_outflows ?? "0.00")}
                  </div>
                  <small style={{ fontSize: 11, color: "#991b1b" }}>Total physical cash spent/deposited</small>
                </div>
              </div>

              {/* Outflow Category Cards */}
              <div style={{ padding: "14px 18px", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, background: "#fafaf9", borderBottom: "1px solid #f5f5f4" }}>
                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>⛽ Operating Expenses</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#b91c1c", marginTop: 2 }}>
                    {rupees(new Decimal(d.outflows_summary?.expenses_cash ?? "0").plus(new Decimal(d.outflows_summary?.expenses_bank ?? "0")).toFixed(2))}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>
                    Cash: {rupees(d.outflows_summary?.expenses_cash ?? "0.00")}
                    {d.outflows_summary?.expenses_bank && d.outflows_summary.expenses_bank !== "0.00" ? ` · Bank: ${rupees(d.outflows_summary.expenses_bank)}` : ""}
                  </div>
                </div>

                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>👥 Staff Wages & Advances</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#b91c1c", marginTop: 2 }}>
                    {rupees(new Decimal(d.outflows_summary?.salaries_cash ?? "0").plus(new Decimal(d.outflows_summary?.salaries_bank ?? "0")).toFixed(2))}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>
                    Cash: {rupees(d.outflows_summary?.salaries_cash ?? "0.00")}
                    {d.outflows_summary?.salaries_bank && d.outflows_summary.salaries_bank !== "0.00" ? ` · Bank: ${rupees(d.outflows_summary.salaries_bank)}` : ""}
                  </div>
                </div>

                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>🏦 Cash Deposited to Bank</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#c2410c", marginTop: 2 }}>
                    {rupees(d.outflows_summary?.deposits_cash ?? "0.00")}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>Cash deposited into bank accounts</div>
                </div>

                <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: 8, border: "1px solid #e7e5e4" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>↩️ Returns & Refunds</div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#b91c1c", marginTop: 2 }}>
                    {rupees(d.outflows_summary?.refunds_cash ?? "0.00")}
                  </div>
                  <div style={{ fontSize: 11, color: "#78716c" }}>Customer cash refunds</div>
                </div>
              </div>

              {/* Itemized Outflow List */}
              <div style={{ padding: "12px 18px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, flexWrap: "wrap", gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>
                    Itemized Outflow Vouchers ({sortedOutflowItems.length})
                  </span>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => setOutflowSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
                      style={{
                        background: "#f1f5f9",
                        border: "1px solid #cbd5e1",
                        borderRadius: 6,
                        color: "#334155",
                        fontSize: 11,
                        padding: "2px 8px",
                        cursor: "pointer",
                        fontWeight: 600,
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                      title="Click to toggle sorting based on time"
                    >
                      <span>Time: {outflowSortOrder === "asc" ? "Morning first (AM → PM) ↑" : "Latest first (PM → AM) ↓"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowOutflowItems(!showOutflowItems)}
                      style={{ background: "none", border: "none", color: "#0f766e", fontSize: 12, cursor: "pointer", fontWeight: 600 }}
                    >
                      {showOutflowItems ? "Hide list" : "Show list"}
                    </button>
                  </div>
                </div>

                {showOutflowItems && (
                  <div style={{ maxHeight: 360, overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: 8 }}>
                    {sortedOutflowItems.length > 0 ? (
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#64748b" }}>
                            <th
                              style={{ padding: "6px 8px", textAlign: "left", cursor: "pointer", userSelect: "none" }}
                              onClick={() => setOutflowSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
                              title="Click to sort based on time"
                            >
                              Doc # & Time {outflowSortOrder === "asc" ? "↑" : "↓"}
                            </th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Payee / Purpose</th>
                            <th style={{ padding: "6px 8px", textAlign: "center" }}>Category</th>
                            <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sortedOutflowItems.map((item: DayLedgerItem) => (
                            <tr key={item.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px 8px" }}>
                                {onSelect ? (
                                  <button
                                    type="button"
                                    onClick={() => onSelect(item.id)}
                                    style={{ background: "none", border: "none", padding: 0, color: "#0284c7", fontWeight: 600, cursor: "pointer", fontSize: 12 }}
                                  >
                                    {item.no}
                                  </button>
                                ) : (
                                  <span style={{ fontWeight: 600 }}>{item.no}</span>
                                )}
                                <div style={{ fontSize: 10, color: "#94a3b8" }}>{item.time}</div>
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <div style={{ fontWeight: 600, color: "#1e293b" }}>{item.party}</div>
                                {item.note && <div style={{ fontSize: 11, color: "#64748b" }}>{item.note}</div>}
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "center" }}>
                                <span
                                  style={{
                                    display: "inline-block",
                                    padding: "2px 6px",
                                    borderRadius: 4,
                                    fontSize: 10,
                                    fontWeight: 700,
                                    background:
                                      item.category === "deposit"
                                        ? "#eff6ff"
                                        : item.category === "salary"
                                          ? "#faf5ff"
                                          : "#fee2e2",
                                    color:
                                      item.category === "deposit"
                                        ? "#1d4ed8"
                                        : item.category === "salary"
                                          ? "#7e22ce"
                                          : "#991b1b",
                                    textTransform: "uppercase",
                                  }}
                                >
                                  {item.category === "deposit"
                                    ? "BANK DEPOSIT"
                                    : item.category === "salary"
                                      ? "STAFF PAYOUT"
                                      : item.category?.toUpperCase() || "EXPENSE"}
                                </span>
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, color: "#b91c1c" }}>
                                {rupees(item.amount)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p style={{ padding: 16, textAlign: "center", color: "#94a3b8", fontSize: 12 }}>No disbursements recorded on this date.</p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* SALESMAN DAILY ACCOUNTABILITY MATRIX */}
          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: 12, overflow: "hidden", marginBottom: 20 }}>
            <div style={{ padding: "14px 18px", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15, color: "#0f172a" }}>
                  📋 SALESMAN DAILY ACCOUNTABILITY & DEBT TALLY
                </h3>
                <small style={{ color: "#64748b", fontSize: 12 }}>
                  Daily billing, returns, cash & online handovers per salesman / beat
                </small>
              </div>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                    <th style={{ padding: "10px 14px", textAlign: "left" }}>Salesman</th>
                    <th style={{ padding: "10px 14px", textAlign: "right" }}>Opening Due</th>
                    <th style={{ padding: "10px 14px", textAlign: "right" }}>Billed (+)</th>
                    <th style={{ padding: "10px 14px", textAlign: "right" }}>Returns (-)</th>
                    <th style={{ padding: "10px 14px", textAlign: "right" }}>Cash Paid (-)</th>
                    <th style={{ padding: "10px 14px", textAlign: "right" }}>Online Paid (-)</th>
                    <th style={{ padding: "10px 14px", textAlign: "right" }}>Net Change</th>
                    <th style={{ padding: "10px 14px", textAlign: "right" }}>Closing Due</th>
                  </tr>
                </thead>
                <tbody>
                  {d.salesmen_ledger && d.salesmen_ledger.length > 0 ? (
                    d.salesmen_ledger.map((s: any) => {
                      const netDelta = new Decimal(s.billed_today)
                        .minus(new Decimal(s.returned_today))
                        .minus(new Decimal(s.cash_collected))
                        .minus(new Decimal(s.online_collected));
                      const netDeltaStr = netDelta.toFixed(2);
                      const isUp = netDelta.gt(0);
                      const isDown = netDelta.lt(0);

                      return (
                        <tr key={s.salesman_id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "10px 14px", fontWeight: 700, color: "#0f172a" }}>
                            {s.salesman_name} <span style={{ fontSize: 11, color: "#94a3b8", fontWeight: 400 }}>({s.salesman_code})</span>
                          </td>
                          <td style={{ padding: "10px 14px", textAlign: "right", color: "#64748b" }}>
                            {rupees(s.opening_due)}
                          </td>
                          <td style={{ padding: "10px 14px", textAlign: "right", fontWeight: 600, color: "#1e293b" }}>
                            {s.billed_today !== "0.00" ? `+${rupees(s.billed_today)}` : "—"}
                          </td>
                          <td style={{ padding: "10px 14px", textAlign: "right", color: "#b91c1c" }}>
                            {s.returned_today !== "0.00" ? `-${rupees(s.returned_today)}` : "—"}
                          </td>
                          <td style={{ padding: "10px 14px", textAlign: "right", fontWeight: 600, color: "#166534" }}>
                            {s.cash_collected !== "0.00" ? `-${rupees(s.cash_collected)}` : "—"}
                          </td>
                          <td style={{ padding: "10px 14px", textAlign: "right", fontWeight: 600, color: "#2563eb" }}>
                            {s.online_collected !== "0.00" ? `-${rupees(s.online_collected)}` : "—"}
                          </td>
                          <td
                            style={{
                              padding: "10px 14px",
                              textAlign: "right",
                              fontWeight: 700,
                              color: isUp ? "#b91c1c" : isDown ? "#166534" : "#64748b",
                            }}
                          >
                            {isUp ? `+${rupees(netDeltaStr)}` : isDown ? `-${rupees(netDelta.abs().toFixed(2))}` : "₹0.00"}
                          </td>
                          <td style={{ padding: "10px 14px", textAlign: "right", fontWeight: 800, color: "#0f172a" }}>
                            {rupees(s.closing_due)}
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan={8} style={{ padding: 24, textAlign: "center", color: "#94a3b8" }}>
                        No salesman activity or outstanding balances on this date.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {/* CLOSE CASH DAY MODAL OVERLAY */}
      {isClosingOpen && (
        <div
          role="dialog"
          aria-modal="true"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.65)",
            backdropFilter: "blur(2px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: 16,
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: 14,
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
              maxWidth: 500,
              width: "100%",
              overflow: "hidden",
            }}
          >
            <div style={{ background: "#0f766e", padding: "16px 20px", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 16 }}>Lock & Close Day: {dateLabel(selectedDate)}</h3>
                <small style={{ color: "#ccfbf1", fontSize: 12 }}>Verify physical cash notes in drawer before sealing</small>
              </div>
              <button
                type="button"
                onClick={() => setIsClosingOpen(false)}
                disabled={closeBusy}
                style={{ background: "none", border: "none", color: "#ffffff", cursor: "pointer", fontSize: 18 }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleCloseDay} style={{ padding: "20px" }}>
              {closeError && (
                <div role="alert" className="error" style={{ marginBottom: 16, fontSize: 13 }}>
                  {closeError}
                </div>
              )}

              {accountsToClose.map((a: any) => {
                const id = a.account_id;
                const expected = a.expected;
                const expectedCents = parseCents(expected);
                const countedStr = (closeCounts[id] ?? "").replace(/,/g, "").trim();
                const isCountValid = /^\d+(?:\.\d{1,2})?$/.test(countedStr);
                const countedCents = isCountValid ? parseCents(countedStr) : 0n;
                const diffCents = countedStr && isCountValid ? countedCents - expectedCents : 0n;
                const diffFormatted = formatCents(diffCents);

                return (
                  <div
                    key={id}
                    style={{
                      background: "#f8fafc",
                      padding: 14,
                      borderRadius: 10,
                      border: "1px solid #e2e8f0",
                      marginBottom: 16,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8, fontSize: 13 }}>
                      <span><b>{a.account_name}</b> ({a.holder || "Drawer"})</span>
                      <span>Expected: <b style={{ color: "#0f766e" }}>{rupees(expected)}</b></span>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 8 }}>
                      <Field label="Physical Counted Cash (₹) *">
                        <input
                          type="text"
                          inputMode="decimal"
                          value={closeCounts[id] ?? ""}
                          onChange={(e) => setCloseCounts({ ...closeCounts, [id]: e.target.value })}
                          placeholder="0.00"
                          required
                          style={{ fontSize: 14, padding: "8px 10px", fontWeight: 700 }}
                        />
                      </Field>

                      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center" }}>
                        <span style={{ fontSize: 11, color: "#64748b", fontWeight: 600 }}>DIFFERENCE</span>
                        <span
                          style={{
                            fontSize: 15,
                            fontWeight: 800,
                            color: diffCents === 0n ? "#16a34a" : "#dc2626",
                            marginTop: 4,
                          }}
                        >
                          {diffCents === 0n ? "₹0.00 (Exact Match)" : `₹${diffFormatted} (${diffCents > 0n ? "Surplus" : "Shortage"})`}
                        </span>
                      </div>
                    </div>

                    {diffCents !== 0n && (
                      <Field label="Explanation for difference (Required, min 3 chars) *">
                        <input
                          type="text"
                          value={closeReasons[id] ?? ""}
                          onChange={(e) => setCloseReasons({ ...closeReasons, [id]: e.target.value })}
                          placeholder="Reason for shortage/surplus..."
                          required
                          style={{ fontSize: 13, padding: "8px 10px" }}
                        />
                      </Field>
                    )}
                  </div>
                );
              })}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
                <Button
                  type="button"
                  className="secondary"
                  onClick={() => setIsClosingOpen(false)}
                  disabled={closeBusy}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  className="primary"
                  disabled={closeBusy}
                  style={{ background: "#0f766e", borderColor: "#0d9488" }}
                >
                  {closeBusy ? "Closing & Locking..." : "Confirm & Lock Day Close"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}

export function OnlineVerificationReport({
  masters,
  onSelect,
  defaultDate,
}: {
  masters: Row;
  onSelect?: (id: string) => void;
  defaultDate: string;
}) {
  const qc = useQueryClient();
  const today = defaultDate || new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
  }).format(new Date());

  const [from, setFrom] = useState(today.slice(0, 7) + "-01");
  const [to, setTo] = useState(today);
  const [statusFilter, setStatusFilter] = useState<"pending" | "rechecked" | "all">("pending");
  const [selectedAccount, setSelectedAccount] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectedAmounts, setSelectedAmounts] = useState<Record<string, string>>({});
  const [pageOffset, setPageOffset] = useState(0);
  const PAGE_SIZE = 15;
  const chunkRowSpan = 90; // 6 pages × 15 rows; fetch 100 rows (10 lookahead)
  const chunkFetchLimit = 100;
  const serverOffset = Math.floor(pageOffset / chunkRowSpan) * chunkRowSpan;
  const localOffset = pageOffset - serverOffset;
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState("");
  const [saveError, setSaveError] = useState("");

  const bankAccounts = useMemo(() => {
    return arr(masters.accounts).filter(
      (a) => a.type === "bank" && a.active !== false,
    );
  }, [masters.accounts]);

  // Query online transactions in 100-row chunks with server-side status, account, and search filters
  const q = useQuery<Row>({
    queryKey: ["report-online-verification", from, to, statusFilter, selectedAccount, searchQuery, serverOffset],
    queryFn: async () => {
      const params = new URLSearchParams({
        from,
        to,
        status: statusFilter,
        limit: String(chunkFetchLimit),
        offset: String(serverOffset),
      });
      if (selectedAccount) params.set("accountId", selectedAccount);
      if (searchQuery.trim()) params.set("search", searchQuery.trim());
      return api<Row>(`reports/online_verification?${params.toString()}`, rowSchema);
    },
  });

  const allRows: Row[] = useMemo(() => arr(q.data?.rows), [q.data]);
  const summary = (q.data?.summary && typeof q.data.summary === "object") ? (q.data.summary as Row) : null;

  const pendingCount = Number(summary?.pending_count ?? 0);
  const recheckedCount = Number(summary?.rechecked_count ?? 0);
  const allCount = Number(summary?.all_count ?? 0);

  const displayedRows = allRows;
  const paginatedRows = useMemo(
    () => displayedRows.slice(localOffset, localOffset + PAGE_SIZE),
    [displayedRows, localOffset],
  );
  const hasMoreOnServer = displayedRows.length === chunkFetchLimit;
  const hasNextPage = localOffset + PAGE_SIZE < displayedRows.length || (displayedRows.length > 0 && hasMoreOnServer);

  const pendingTotal = str(summary?.pending_total ?? "0.00");
  const recheckedTotal = str(summary?.rechecked_total ?? "0.00");

  const selectedTotal = useMemo(() => {
    let total = new Decimal(0);
    for (const id of selectedIds) {
      total = total.plus(new Decimal(selectedAmounts[id] || "0"));
    }
    return total.toFixed(2);
  }, [selectedAmounts, selectedIds]);

  const handleTabChange = (tab: "pending" | "rechecked" | "all") => {
    setStatusFilter(tab);
    setSelectedIds(new Set());
    setSelectedAmounts({});
    setPageOffset(0);
    setSaveError("");
    setSaveSuccess("");
  };

  const toggleSelect = (id: string) => {
    const rowAmt = str(allRows.find((r) => str(r.id) === id)?.amount ?? "0");
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    setSelectedAmounts((prev) => {
      const next = { ...prev };
      if (id in next && selectedIds.has(id)) {
        delete next[id];
      } else {
        next[id] = rowAmt;
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    const pageIds = paginatedRows.map((r) => str(r.id));
    const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        for (const id of pageIds) next.delete(id);
      } else {
        for (const id of pageIds) next.add(id);
      }
      return next;
    });
    setSelectedAmounts((prev) => {
      const next = { ...prev };
      if (allPageSelected) {
        for (const id of pageIds) delete next[id];
      } else {
        for (const r of paginatedRows) next[str(r.id)] = str(r.amount ?? "0");
      }
      return next;
    });
  };

  const handleBatchSave = async () => {
    if (selectedIds.size === 0) return;
    setIsSaving(true);
    setSaveError("");
    setSaveSuccess("");
    try {
      const documentIds = Array.from(selectedIds);
      await api(
        "online-transactions/batch-recheck",
        z.any(),
        { documentIds, recheck: true },
        "POST",
      );
      await qc.invalidateQueries({ queryKey: ["report-online-verification"] });
      setSaveSuccess(`✓ Successfully marked ${documentIds.length} online transaction(s) as rechecked.`);
      setSelectedIds(new Set());
      setSelectedAmounts({});
    } catch (err: any) {
      setSaveError(err.message || "Failed to save rechecked status.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleUndoSingle = async (docId: string) => {
    setIsSaving(true);
    setSaveError("");
    setSaveSuccess("");
    try {
      await api(
        "online-transactions/batch-recheck",
        z.any(),
        { documentIds: [docId], recheck: false },
        "POST",
      );
      await qc.invalidateQueries({ queryKey: ["report-online-verification"] });
      setSaveSuccess("✓ Moved transaction back to pending recheck.");
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(docId);
        return next;
      });
      setSelectedAmounts((prev) => {
        const next = { ...prev };
        delete next[docId];
        return next;
      });
    } catch (err: any) {
      setSaveError(err.message || "Failed to undo transaction status.");
    } finally {
      setIsSaving(false);
    }
  };

  const setDateShortcut = (type: "today" | "yesterday" | "this_month") => {
    if (type === "today") {
      setFrom(today);
      setTo(today);
    } else if (type === "yesterday") {
      const [y, m, d] = today.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      dt.setUTCDate(dt.getUTCDate() - 1);
      const yStr = dt.toISOString().slice(0, 10);
      setFrom(yStr);
      setTo(yStr);
    } else if (type === "this_month") {
      setFrom(today.slice(0, 7) + "-01");
      setTo(today);
    }
    setSelectedIds(new Set());
    setSelectedAmounts({});
    setPageOffset(0);
  };

  const isAllSelected = paginatedRows.length > 0 && paginatedRows.every((r) => selectedIds.has(str(r.id)));

  const renderStreamBadge = (stream: string) => {
    const s = String(stream || "").toLowerCase();
    let bg = "#e0f2fe";
    let color = "#0369a1";
    let border = "#bae6fd";
    if (s.includes("direct")) {
      bg = "#e0e7ff";
      color = "#3730a3";
      border = "#c7d2fe";
    } else if (s.includes("foods")) {
      bg = "#fef3c7";
      color = "#92400e";
      border = "#fde68a";
    } else if (s.includes("sony")) {
      bg = "#ccfbf1";
      color = "#115e59";
      border = "#99f6e4";
    } else if (s.includes("credit")) {
      bg = "#f3e8ff";
      color = "#6b21a8";
      border = "#e9d5ff";
    }
    return (
      <span
        style={{
          display: "inline-block",
          padding: "2px 8px",
          borderRadius: "9999px",
          fontSize: "0.75rem",
          fontWeight: 600,
          backgroundColor: bg,
          color,
          border: `1px solid ${border}`,
          whiteSpace: "nowrap",
        }}
      >
        {stream}
      </span>
    );
  };

  return (
    <section className="panel" style={{ marginTop: 6, borderRadius: 16 }}>
      {/* Top Title & Filters Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 16,
          marginBottom: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <ShieldCheck style={{ width: 22, height: 22, color: "#0f766e" }} />
          <strong
            style={{
              textTransform: "uppercase",
              fontSize: "0.88rem",
              letterSpacing: "0.6px",
              color: "#44403c",
              fontWeight: 800,
            }}
          >
            ONLINE TRANSACTIONS VERIFICATION & BANK RECHECK
          </strong>
        </div>

        {/* Date Filters & Account Selector */}
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {/* Quick Shortcuts */}
          <div style={{ display: "flex", gap: 4, background: "#f5f5f4", padding: 3, borderRadius: 8 }}>
            <button
              type="button"
              onClick={() => setDateShortcut("today")}
              style={{
                border: "none",
                background: from === today && to === today ? "#fff" : "transparent",
                color: from === today && to === today ? "#0f766e" : "#57534e",
                fontWeight: from === today && to === today ? 700 : 500,
                fontSize: 12,
                padding: "3px 8px",
                borderRadius: 6,
                cursor: "pointer",
                boxShadow: from === today && to === today ? "0 1px 2px rgba(0,0,0,0.06)" : "none",
              }}
            >
              Today
            </button>
            <button
              type="button"
              onClick={() => setDateShortcut("yesterday")}
              style={{
                border: "none",
                background: "transparent",
                color: "#57534e",
                fontWeight: 500,
                fontSize: 12,
                padding: "3px 8px",
                borderRadius: 6,
                cursor: "pointer",
              }}
            >
              Yesterday
            </button>
            <button
              type="button"
              onClick={() => setDateShortcut("this_month")}
              style={{
                border: "none",
                background: from === today.slice(0, 7) + "-01" && to === today ? "#fff" : "transparent",
                color: from === today.slice(0, 7) + "-01" && to === today ? "#0f766e" : "#57534e",
                fontWeight: from === today.slice(0, 7) + "-01" && to === today ? 700 : 500,
                fontSize: 12,
                padding: "3px 8px",
                borderRadius: 6,
                cursor: "pointer",
                boxShadow: from === today.slice(0, 7) + "-01" && to === today ? "0 1px 2px rgba(0,0,0,0.06)" : "none",
              }}
            >
              This Month
            </button>
          </div>

          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem", color: "#78716c" }}>
            <span>From:</span>
            <input
              type="date"
              max={today}
              value={from}
              onChange={(e) => {
                const val = e.target.value;
                setFrom(val);
                if (val && to && val > to) setTo(val);
                setSelectedIds(new Set());
                setSelectedAmounts({});
                setPageOffset(0);
              }}
              style={{ padding: "4px 8px", fontSize: "0.85rem", borderRadius: 6, border: "1px solid #d6d3d1" }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem", color: "#78716c" }}>
            <span>To:</span>
            <input
              type="date"
              max={today}
              value={to}
              onChange={(e) => {
                const val = e.target.value;
                setTo(val);
                if (val && from && val < from) setFrom(val);
                setSelectedIds(new Set());
                setSelectedAmounts({});
                setPageOffset(0);
              }}
              style={{ padding: "4px 8px", fontSize: "0.85rem", borderRadius: 6, border: "1px solid #d6d3d1" }}
            />
          </label>

          {/* Account Filter */}
          <select
            value={selectedAccount}
            onChange={(e) => {
              setSelectedAccount(e.target.value);
              setSelectedIds(new Set());
              setPageOffset(0);
            }}
            style={{
              padding: "4px 10px",
              fontSize: "0.85rem",
              borderRadius: 6,
              border: "1px solid #d6d3d1",
              background: "#fff",
              color: "#374151",
            }}
          >
            <option value="">All Receiving Accounts</option>
            {bankAccounts.map((acc) => (
              <option key={str(acc.id)} value={str(acc.id)}>
                {str(acc.name)} ({str(acc.holder || "Bank")})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Sub-Tabs: Pending / Rechecked / All & Search Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 12,
          marginBottom: 16,
          borderBottom: "1px solid #f0f0f0",
          paddingBottom: 12,
        }}
      >
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            onClick={() => handleTabChange("pending")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "6px 14px",
              borderRadius: 8,
              border: statusFilter === "pending" ? "1px solid #0f766e" : "1px solid #e5e7eb",
              backgroundColor: statusFilter === "pending" ? "#0f766e" : "#f9fafb",
              color: statusFilter === "pending" ? "#fff" : "#4b5563",
              fontWeight: statusFilter === "pending" ? 700 : 500,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            <span>Pending Recheck</span>
            <span
              style={{
                backgroundColor: statusFilter === "pending" ? "rgba(255,255,255,0.25)" : "#e5e7eb",
                color: statusFilter === "pending" ? "#fff" : "#374151",
                padding: "1px 7px",
                borderRadius: "9999px",
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              {pendingCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleTabChange("rechecked")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "6px 14px",
              borderRadius: 8,
              border: statusFilter === "rechecked" ? "1px solid #0f766e" : "1px solid #e5e7eb",
              backgroundColor: statusFilter === "rechecked" ? "#0f766e" : "#f9fafb",
              color: statusFilter === "rechecked" ? "#fff" : "#4b5563",
              fontWeight: statusFilter === "rechecked" ? 700 : 500,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            <span>Rechecked (History)</span>
            <span
              style={{
                backgroundColor: statusFilter === "rechecked" ? "rgba(255,255,255,0.25)" : "#e5e7eb",
                color: statusFilter === "rechecked" ? "#fff" : "#374151",
                padding: "1px 7px",
                borderRadius: "9999px",
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              {recheckedCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleTabChange("all")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "6px 14px",
              borderRadius: 8,
              border: statusFilter === "all" ? "1px solid #0f766e" : "1px solid #e5e7eb",
              backgroundColor: statusFilter === "all" ? "#0f766e" : "#f9fafb",
              color: statusFilter === "all" ? "#fff" : "#4b5563",
              fontWeight: statusFilter === "all" ? 700 : 500,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            <span>All Transactions</span>
            <span
              style={{
                backgroundColor: statusFilter === "all" ? "rgba(255,255,255,0.25)" : "#e5e7eb",
                color: statusFilter === "all" ? "#fff" : "#374151",
                padding: "1px 7px",
                borderRadius: "9999px",
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              {allCount}
            </span>
          </button>
        </div>

        {/* Search Bar */}
        <div style={{ position: "relative", minWidth: 260 }}>
          <Search
            style={{
              position: "absolute",
              left: 10,
              top: "50%",
              transform: "translateY(-50%)",
              width: 15,
              height: 15,
              color: "#9ca3af",
            }}
          />
          <input
            type="text"
            placeholder="Search receipt, customer, notes, or amount…"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPageOffset(0);
            }}
            style={{
              padding: "6px 12px 6px 32px",
              fontSize: "0.85rem",
              borderRadius: 8,
              border: "1px solid #d1d5db",
              width: "100%",
            }}
          />
        </div>
      </div>

      {/* Summary KPI & Action Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 12,
          padding: "12px 16px",
          backgroundColor: "#f8fafc",
          border: "1px solid #e2e8f0",
          borderRadius: 12,
          marginBottom: 16,
        }}
      >
        <div style={{ display: "flex", gap: 20, alignItems: "center", flexWrap: "wrap" }}>
          <div>
            <span style={{ fontSize: 12, color: "#64748b", textTransform: "uppercase", fontWeight: 600 }}>
              Pending Recheck
            </span>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#b45309" }}>
              {rupees(pendingTotal)} <span style={{ fontSize: 12, fontWeight: 500, color: "#78716c" }}>({pendingCount} items)</span>
            </div>
          </div>

          <div style={{ borderLeft: "1px solid #cbd5e1", paddingLeft: 16 }}>
            <span style={{ fontSize: 12, color: "#64748b", textTransform: "uppercase", fontWeight: 600 }}>
              Already Rechecked
            </span>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#15803d" }}>
              {rupees(recheckedTotal)} <span style={{ fontSize: 12, fontWeight: 500, color: "#78716c" }}>({recheckedCount} items)</span>
            </div>
          </div>

          {statusFilter === "pending" && selectedIds.size > 0 && (
            <div style={{ borderLeft: "1px solid #cbd5e1", paddingLeft: 16 }}>
              <span style={{ fontSize: 12, color: "#0369a1", textTransform: "uppercase", fontWeight: 700 }}>
                Selected to Save
              </span>
              <div style={{ fontSize: 16, fontWeight: 800, color: "#0284c7" }}>
                {rupees(selectedTotal)} <span style={{ fontSize: 12, fontWeight: 600 }}>({selectedIds.size} items)</span>
              </div>
            </div>
          )}
        </div>

        {/* Batch Save Action Button */}
        {statusFilter === "pending" && (
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <Button
              className="primary"
              disabled={selectedIds.size === 0 || isSaving}
              onClick={handleBatchSave}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                backgroundColor: selectedIds.size > 0 ? "#15803d" : undefined,
                borderColor: selectedIds.size > 0 ? "#166534" : undefined,
                fontWeight: 600,
                padding: "8px 18px",
                fontSize: 13,
              }}
            >
              <CheckCircle2 style={{ width: 16, height: 16 }} />
              {isSaving ? "Saving..." : `Save Checked (${selectedIds.size})`}
            </Button>
          </div>
        )}
      </div>

      {/* Notifications */}
      {saveSuccess && (
        <div
          role="status"
          style={{
            padding: "10px 14px",
            backgroundColor: "#f0fdf4",
            color: "#166534",
            border: "1px solid #bbf7d0",
            borderRadius: 8,
            marginBottom: 14,
            fontSize: 13,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>{saveSuccess}</span>
          <button
            type="button"
            onClick={() => setSaveSuccess("")}
            style={{ border: "none", background: "transparent", color: "#166534", cursor: "pointer", fontWeight: 700 }}
          >
            ✕
          </button>
        </div>
      )}

      {saveError && (
        <div
          role="alert"
          style={{
            padding: "10px 14px",
            backgroundColor: "#fef2f2",
            color: "#991b1b",
            border: "1px solid #fecaca",
            borderRadius: 8,
            marginBottom: 14,
            fontSize: 13,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>{saveError}</span>
          <button
            type="button"
            onClick={() => setSaveError("")}
            style={{ border: "none", background: "transparent", color: "#991b1b", cursor: "pointer", fontWeight: 700 }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Transactions Table */}
      {q.isPending ? (
        <p style={{ padding: "28px 0", color: "#78716c", textAlign: "center" }}>Loading online transactions…</p>
      ) : q.isError ? (
        <p role="alert" className="error">
          {q.error.message}
        </p>
      ) : displayedRows.length === 0 ? (
        <div style={{ textAlign: "center", padding: "40px 16px", color: "#64748b" }}>
          <CheckCircle2 style={{ width: 36, height: 36, color: "#94a3b8", margin: "0 auto 12px" }} />
          <p style={{ fontWeight: 600, fontSize: 15, margin: 0 }}>
            {statusFilter === "pending"
              ? "All clear! No pending online transactions to recheck."
              : statusFilter === "rechecked"
                ? "No rechecked transactions found for this date range."
                : "No online transactions match the selected filters."}
          </p>
          <p style={{ fontSize: 13, color: "#94a3b8", marginTop: 4 }}>
            {statusFilter === "pending"
              ? "Any new online receipts recorded in bills, cigarette sales, foods, or Sony will appear here."
              : "Try widening your date range or clearing the search query."}
          </p>
        </div>
      ) : (
        <div style={{ overflowX: "auto", border: "1px solid #e5e7eb", borderRadius: 8 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ backgroundColor: "#f8fafc", borderBottom: "2px solid #e2e8f0", textAlign: "left" }}>
                {statusFilter === "pending" && (
                  <th style={{ padding: "10px 12px", width: 44, textAlign: "center" }}>
                    <input
                      type="checkbox"
                      checked={isAllSelected}
                      onChange={toggleSelectAll}
                      title={isAllSelected ? "Deselect all" : "Select all visible"}
                      style={{ cursor: "pointer", width: 16, height: 16 }}
                    />
                  </th>
                )}
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700 }}>Date & Time</th>
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700 }}>Receipt ID</th>
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700, textAlign: "right" }}>Amount</th>
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700 }}>Stream</th>
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700 }}>From Where in Detail</th>
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700 }}>Receiving Account</th>
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700 }}>Notes / Remarks</th>
                <th style={{ padding: "10px 12px", color: "#475569", fontWeight: 700, textAlign: "center", width: 110 }}>
                  Status / Action
                </th>
              </tr>
            </thead>
            <tbody>
              {paginatedRows.map((r) => {
                const isSelected = selectedIds.has(str(r.id));
                const isRechecked = Boolean(r.rechecked);

                return (
                  <tr
                    key={str(r.id)}
                    style={{
                      borderBottom: "1px solid #e5e7eb",
                      backgroundColor: isSelected ? "#f0fdf4" : undefined,
                      transition: "background-color 0.1s ease",
                    }}
                  >
                    {statusFilter === "pending" && (
                      <td style={{ padding: "10px 12px", textAlign: "center" }}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelect(str(r.id))}
                          style={{ cursor: "pointer", width: 16, height: 16 }}
                        />
                      </td>
                    )}
                    <td style={{ padding: "10px 12px", whiteSpace: "nowrap", color: "#334155" }}>
                      <div>{dateLabel(str(r.date))}</div>
                      {Boolean(r.created_at) && (
                        <div style={{ fontSize: 11, color: "#94a3b8" }}>{timeOnlyLabel(str(r.created_at))}</div>
                      )}
                    </td>
                    <td style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>
                      {onSelect ? (
                        <button
                          type="button"
                          onClick={() => onSelect(str(r.id))}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "#0284c7",
                            fontWeight: 700,
                            cursor: "pointer",
                            padding: 0,
                            textDecoration: "underline",
                            fontFamily: "monospace",
                            fontSize: "0.85rem",
                          }}
                        >
                          {str(r.receipt_id || r.id)}
                        </button>
                      ) : (
                        <span style={{ fontFamily: "monospace", fontWeight: 600 }}>{str(r.receipt_id || r.id)}</span>
                      )}
                    </td>
                    <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                      <strong style={{ color: "#065f46", fontSize: "0.95rem" }}>{rupees(str(r.amount))}</strong>
                    </td>
                    <td style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>
                      {renderStreamBadge(str(r.stream))}
                    </td>
                    <td style={{ padding: "10px 12px", color: "#1e293b", fontWeight: 600 }}>
                      {str(r.from_detail || "—")}
                    </td>
                    <td style={{ padding: "10px 12px", whiteSpace: "nowrap", color: "#475569", fontSize: 12 }}>
                      <span
                        style={{
                          backgroundColor: "#f1f5f9",
                          padding: "2px 8px",
                          borderRadius: 4,
                          border: "1px solid #e2e8f0",
                        }}
                      >
                        {str(r.account_name || "Bank")}
                      </span>
                    </td>
                    <td style={{ padding: "10px 12px", color: "#64748b", maxWidth: 220 }}>
                      {str(r.note) ? (
                        <span title={str(r.note)} style={{ wordBreak: "break-word" }}>
                          {str(r.note)}
                        </span>
                      ) : (
                        <span style={{ color: "#cbd5e1" }}>—</span>
                      )}
                    </td>
                    <td style={{ padding: "10px 12px", textAlign: "center", whiteSpace: "nowrap" }}>
                      {isRechecked ? (
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}>
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              color: "#16a34a",
                              fontWeight: 700,
                              fontSize: 11,
                              backgroundColor: "#f0fdf4",
                              padding: "2px 8px",
                              borderRadius: 6,
                              border: "1px solid #bbf7d0",
                            }}
                          >
                            <Check style={{ width: 12, height: 12 }} /> Rechecked
                          </span>
                          <button
                            type="button"
                            onClick={() => handleUndoSingle(str(r.id))}
                            style={{
                              border: "none",
                              background: "transparent",
                              color: "#dc2626",
                              fontSize: 11,
                              cursor: "pointer",
                              textDecoration: "underline",
                              padding: "1px 4px",
                            }}
                            title="Move back to pending recheck"
                          >
                            Undo
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => toggleSelect(str(r.id))}
                          style={{
                            border: isSelected ? "1px solid #16a34a" : "1px solid #d1d5db",
                            backgroundColor: isSelected ? "#16a34a" : "#fff",
                            color: isSelected ? "#fff" : "#374151",
                            padding: "3px 10px",
                            borderRadius: 6,
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          {isSelected ? "✓ Checked" : "Check"}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {(paginatedRows.length > 0 || pageOffset > 0) && (
        <div className="pagination" style={{ marginTop: 14, flexWrap: "wrap", gap: 8 }}>
          <Button
            className="secondary"
            disabled={pageOffset === 0}
            onClick={() => setPageOffset(Math.max(0, pageOffset - PAGE_SIZE))}
          >
            Previous
          </Button>
          <span>
            {paginatedRows.length > 0
              ? `Records ${pageOffset + 1}–${pageOffset + paginatedRows.length}`
              : `Offset ${pageOffset}`}
          </span>
          <Button
            className="secondary"
            disabled={!hasNextPage}
            onClick={() => setPageOffset(pageOffset + PAGE_SIZE)}
          >
            Next
          </Button>
        </div>
      )}
    </section>
  );
}

export function ReportExplorer({
  masters,
  onSelect,
  activeTab: propActiveTab,
  setActiveTab: propSetActiveTab,
  reportDate,
}: {
  masters: Row;
  onSelect?: (id: string) => void;
  activeTab?: string;
  setActiveTab?: (tab: string) => void;
  reportDate?: string;
}) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
  }).format(new Date()),
    [localActiveTab, setLocalActiveTab] = useState<string>("day_ledger"),
    activeTab = propActiveTab ?? localActiveTab,
    setActiveTab = propSetActiveTab ?? setLocalActiveTab,
    [from, setFrom] = useState(today.slice(0, 7) + "-01"),
    [to, setTo] = useState(today),
    [searchQuery, setSearchQuery] = useState(""),
    [offset, setOffset] = useState(0),
    [exportStatus, setExportStatus] = useState("");

  useEffect(() => {
    if (!exportStatus) return;
    const timer = setTimeout(() => setExportStatus(""), 10000);
    return () => clearTimeout(timer);
  }, [exportStatus]);

  // Dedicated column-wise filters for All Transactions
  const [txColNo, setTxColNo] = useState("");
  const [txColDate, setTxColDate] = useState("");
  const [txColType, setTxColType] = useState("");
  const [txColCategory, setTxColCategory] = useState("");
  const [txColAmount, setTxColAmount] = useState("");
  const [txColStatus, setTxColStatus] = useState("");
  const [txColNote, setTxColNote] = useState("");

  const [debouncedTxFilters, setDebouncedTxFilters] = useState({
    search: "",
    no: "",
    dateSearch: "",
    category: "",
    amount: "",
    status: "",
    note: "",
  });

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedTxFilters({
        search: searchQuery.trim(),
        no: txColNo.trim(),
        dateSearch: txColDate.trim(),
        category: txColCategory.trim(),
        amount: txColAmount.trim(),
        status: txColStatus.trim(),
        note: txColNote.trim(),
      });
    }, 250);
    return () => clearTimeout(t);
  }, [searchQuery, txColNo, txColDate, txColCategory, txColAmount, txColStatus, txColNote]);

  const reportTabs = [
    { id: "day_ledger", label: "Daily Day Book (Ledger)", tableTitle: "DAILY DAY BOOK & CASH DRAWER RECONCILIATION" },
    { id: "online_verification", label: "Online Verification (Recheck)", tableTitle: "ONLINE TRANSACTIONS VERIFICATION & BANK RECHECK" },
    { id: "transactions", label: "All transactions", tableTitle: "ALL TRANSACTIONS REGISTER (BILLS, RECEIPTS, EXPENSES, SALARIES & TRANSFERS)" },
    { id: "stock_verification", label: "Stock Verification (Loading Sheet)", tableTitle: "STOCK VERIFICATION & VEHICLE LOADING DISPATCH SHEET" },
    { id: "closes", label: "Daily closes and differences", tableTitle: "DAILY CASH CLOSINGS & DIFFERENCES" },
  ];

  const PAGE_SIZE = 15;
  const chunkRowSpan = 90; // 6 pages × 15 rows; fetch 100 rows (10 lookahead)
  const chunkFetchLimit = 100;
  const isTxTab = activeTab === "transactions";
  const isChunkedTab = isTxTab || activeTab === "closes";
  const serverOffset = isChunkedTab ? Math.floor(offset / chunkRowSpan) * chunkRowSpan : offset;

  // Map tab id to actual API endpoint
  const apiPath = useMemo(() => {
    const params = new URLSearchParams({ from, to, offset: String(serverOffset) });
    if (isChunkedTab) {
      params.set("limit", String(chunkFetchLimit));
      if (debouncedTxFilters.search) params.set("search", debouncedTxFilters.search);
    }
    if (isTxTab) {
      if (debouncedTxFilters.no) params.set("no", debouncedTxFilters.no);
      if (debouncedTxFilters.dateSearch) params.set("dateSearch", debouncedTxFilters.dateSearch);
      if (txColType) params.set("type", txColType);
      if (debouncedTxFilters.category) params.set("category", debouncedTxFilters.category);
      if (debouncedTxFilters.amount) params.set("amount", debouncedTxFilters.amount);
      if (debouncedTxFilters.status) params.set("status", debouncedTxFilters.status);
      if (debouncedTxFilters.note) params.set("note", debouncedTxFilters.note);
    }
    return `reports/${activeTab}?${params.toString()}`;
  }, [activeTab, from, to, serverOffset, isChunkedTab, isTxTab, txColType, debouncedTxFilters]);

    const q = useQuery<{ rows: Row[]; summary: Row | null }>({
      queryKey: ["report", activeTab, from, to, serverOffset, isTxTab ? txColType : "", isChunkedTab ? debouncedTxFilters : searchQuery],
      queryFn: async () => {
        const res = await api<Row>(apiPath, rowSchema);
        const sum = res.summary && typeof res.summary === "object" ? (res.summary as Row) : null;
        return { rows: arr(res.rows), summary: sum };
      },
      enabled: activeTab !== "stock_verification" && activeTab !== "day_ledger" && activeTab !== "online_verification",
      placeholderData: (prev) => prev,
    });

    const rawRows: Row[] = q.data?.rows ?? [];
    const serverTxSummary = q.data?.summary ?? null;
    const normalizedRows: Row[] = rawRows.map((r) => {
      if (activeTab === "closes") {
        return r;
      }
      let status = str(r.status ?? "");
      if (!status) {
        if (r.kind === "bill" || r.type === "bill") {
          const parts = [str(r.settlement ?? "Unpaid")];
          if (r.returned) parts.push("returned");
          if (r.reversed) parts.push("reversal");
          status = parts.join(" / ");
        } else {
          status = r.reversed ? "Reversed" : "Posted";
        }
      }
      return {
        ...(r.matches ? { ...r, matches: JSON.stringify(r.matches) } : r),
        status,
      };
    });

    // Client-side text filter for tabs whose reports endpoint doesn't accept a search query directly
    const data: Row[] = normalizedRows.filter((r) => {
      if (searchQuery.trim()) {
        const qLower = searchQuery.toLowerCase().trim();
        const matchesSearch = Object.values(r).some((v) =>
          String(v ?? "").toLowerCase().includes(qLower),
        );
        if (!matchesSearch) return false;
      }
      if (activeTab === "transactions") {
        if (txColNo.trim()) {
          const noVal = String(r.no ?? "").toLowerCase();
          if (!noVal.includes(txColNo.toLowerCase().trim())) return false;
        }
        if (txColDate.trim()) {
          const qDate = txColDate.toLowerCase().trim();
          const dateVal = String(r.date ?? "").toLowerCase();
          const formattedVal = dateLabel(r.date).toLowerCase();
          const stampVal = timeOnlyLabel(r.created_at).toLowerCase();
          if (!dateVal.includes(qDate) && !formattedVal.includes(qDate) && !stampVal.includes(qDate)) return false;
        }
        if (txColType) {
          const typeVal = String(r.type ?? "").toLowerCase();
          if (txColType === "foods_receipt") {
            if (!typeVal.startsWith("foods_receipt")) return false;
          } else if (typeVal !== txColType.toLowerCase()) {
            return false;
          }
        }
        if (txColCategory.trim()) {
          const qCat = txColCategory.toLowerCase().trim();
          const catVal = String(r.category ?? "").toLowerCase();
          const subVal = String(r.subtext ?? "").toLowerCase();
          if (!catVal.includes(qCat) && !subVal.includes(qCat)) return false;
        }
        if (txColAmount.trim()) {
          const amtVal = String(r.amount ?? "").toLowerCase();
          if (!amtVal.includes(txColAmount.toLowerCase().trim())) return false;
        }
        if (txColStatus.trim()) {
          const statusVal = String(r.status ?? "").toLowerCase();
          if (!statusVal.includes(txColStatus.toLowerCase().trim())) return false;
        }
        if (txColNote.trim()) {
          const noteVal = String(r.note ?? "").toLowerCase();
          if (!noteVal.includes(txColNote.toLowerCase().trim())) return false;
        }
      }
      return true;
    });

    const summaryTotals = useMemo(() => {
      if (activeTab === "transactions" && serverTxSummary) {
        return {
          totalCount: Number(serverTxSummary.total_count ?? 0),
          billed: D(str(serverTxSummary.billed ?? "0")),
          collections: D(str(serverTxSummary.collections ?? "0")),
          outflows: D(str(serverTxSummary.outflows ?? "0")),
          transfers: D(str(serverTxSummary.transfers ?? "0")),
        };
      }
      let billed = D(0);
      let collections = D(0);
      let outflows = D(0);
      let transfers = D(0);
      for (const r of data) {
        if (r.reversed) continue;
        const t = str(r.type).toLowerCase();
        const amt = D(str(r.amount || "0"));
        if (t === "bill" || t === "sales_return") {
          billed = t === "sales_return" ? billed.minus(amt) : billed.plus(amt);
        } else if (
          t === "receipt_cash" ||
          t === "receipt_online" ||
          t.startsWith("foods_receipt") ||
          t.startsWith("sony_receipt") ||
          t === "employee_receipt"
        ) {
          collections = collections.plus(amt);
        } else if (
          t === "expense" ||
          t === "salary" ||
          t === "staff" ||
          t === "given" ||
          t === "salesman_refund"
        ) {
          outflows = outflows.plus(amt);
        } else if (t === "bank_deposit" || t === "cash_transfer" || t === "cash_handover") {
          transfers = transfers.plus(amt);
        }
      }
    return { totalCount: null as number | null, billed, collections, outflows, transfers };
  }, [activeTab, serverTxSummary, data]);

  const localOffset = isChunkedTab ? Math.max(0, offset - serverOffset) : 0;
  const displayedRows = isChunkedTab ? data.slice(localOffset, localOffset + PAGE_SIZE) : data;
  const hasMoreOnServer = isChunkedTab && rawRows.length === chunkFetchLimit;
  const hasNextTxPage = isChunkedTab && (localOffset + PAGE_SIZE < data.length || (data.length > 0 && hasMoreOnServer));

  const currentTabObj = reportTabs.find((t) => t.id === activeTab) ?? reportTabs[0];

  const handleExport = async () => {
    const snapshot = data.map((r) => ({
      ...r,
      ...(activeTab === "transactions" && r.subtext
        ? { category: `${r.category} (${r.subtext})` }
        : {}),
    }));
    try {
      await api("report-export-audit", rowSchema, {
        name: activeTab,
        from,
        to,
        offset,
        count: snapshot.length,
      });
      const url = URL.createObjectURL(
        new Blob([encodeCsvRows(snapshot)], {
          type: "text/csv;charset=utf-8",
        }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${activeTab}-${from}-${to}.csv`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportStatus("CSV download requested for the exact displayed page.");
    } catch (e) {
      setExportStatus((e as Error).message);
    }
  };

  // Determine columns based on active tab
  const getColumns = (): [string, string, boolean?][] => {
    if (activeTab === "transactions") {
      return [
        ["no", "NO"],
        ["date", "DATE"],
        ["type", "TYPE"],
        ["category", "CATEGORY / PERSON"],
        ["amount", "AMOUNT", true],
        ["status", "STATUS"],
        ["note", "NOTE"],
      ];
    }
    if (activeTab === "closes") {
      return [
        ["date", "DATE"],
        ["account", "ACCOUNT"],
        ["expected", "EXPECTED", true],
        ["counted", "COUNTED", true],
        ["difference", "DIFFERENCE", true],
        ["reason", "REASON"],
        ["state", "STATE"],
      ];
    }
    return reportColumns(data);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Header with Title & Export Button */}
      <div
        className="no-print"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          flexWrap: "wrap",
          gap: 16,
          paddingBottom: 4,
        }}
      >
        <div>
          <h1 style={{ fontSize: "1.85rem", fontWeight: 750, margin: 0, letterSpacing: "-0.5px" }}>
            Financial & Operational Reports
          </h1>
          <p className="muted" style={{ margin: "6px 0 0", fontSize: "0.95rem" }}>
            Trial balances, salesman dues registers, and auditable ledger summaries
          </p>
        </div>
        {activeTab !== "stock_verification" && activeTab !== "day_ledger" && activeTab !== "online_verification" && (
          <Button
            type="button"
            onClick={handleExport}
            disabled={!q.data || q.isFetching}
            style={{
              background: "#18181b",
              color: "#ffffff",
              borderRadius: 24,
              padding: "9px 20px",
              fontWeight: 600,
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              border: "none",
              boxShadow: "0 1px 3px rgba(0,0,0,0.12)",
              cursor: "pointer",
            }}
          >
            <Download size={16} />
            <span>Export {activeTab === "outstanding" ? "Salesmen" : "Report"} CSV</span>
          </Button>
        )}
      </div>

      {/* Modern Horizontal Tabs Bar */}
      <div
        className="no-print"
        style={{
          display: "flex",
          gap: 22,
          overflowX: "auto",
          borderBottom: "1px solid #e7e5e4",
          paddingBottom: 2,
          scrollbarWidth: "none",
        }}
      >
        {reportTabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setOffset(0);
                setExportStatus("");
              }}
              style={{
                background: "none",
                border: "none",
                borderBottom: active ? "2.5px solid #c2410c" : "2.5px solid transparent",
                padding: "8px 2px 10px",
                fontWeight: active ? 700 : 500,
                fontSize: "0.95rem",
                color: active ? "#9a3412" : "#78716c",
                cursor: "pointer",
                whiteSpace: "nowrap",
                transition: "all 0.15s ease",
              }}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {activeTab === "day_ledger" ? (
        <DailyDayLedgerReport masters={masters} onSelect={onSelect} defaultDate={reportDate || to || today} />
      ) : activeTab === "online_verification" ? (
        <OnlineVerificationReport masters={masters} onSelect={onSelect} defaultDate={to || today} />
      ) : activeTab === "stock_verification" ? (
        <StockVerificationReport masters={masters} onSelect={onSelect} defaultDate={today} />
      ) : (
        <section className="panel" style={{ marginTop: 6, borderRadius: 16 }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 16,
              marginBottom: 16,
            }}
          >
            <strong
              style={{
                textTransform: "uppercase",
                fontSize: "0.86rem",
                letterSpacing: "0.6px",
                color: "#44403c",
                fontWeight: 800,
              }}
            >
              {currentTabObj.tableTitle}
            </strong>

            {/* Search & Date range filters */}
            <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="text"
                placeholder={`Filter ${currentTabObj.label.toLowerCase()}…`}
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setOffset(0);
                }}
                style={{
                  padding: "5px 12px",
                  fontSize: "0.85rem",
                  borderRadius: 8,
                  border: "1px solid #d6d3d1",
                  minWidth: 200,
                }}
              />
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem", color: "#78716c" }}>
                <span>From:</span>
                <input
                  type="date"
                  max={today}
                  value={from}
                  onChange={(e) => {
                    const val = e.target.value;
                    setFrom(val);
                    if (val && to && val > to) setTo(val);
                    setOffset(0);
                  }}
                  style={{ padding: "4px 8px", fontSize: "0.85rem", borderRadius: 6, border: "1px solid #d6d3d1" }}
                />
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem", color: "#78716c" }}>
                <span>To / As of:</span>
                <input
                  type="date"
                  max={today}
                  value={to}
                  onChange={(e) => {
                    const val = e.target.value;
                    setTo(val);
                    if (val && from && val < from) setFrom(val);
                    setOffset(0);
                  }}
                  style={{ padding: "4px 8px", fontSize: "0.85rem", borderRadius: 6, border: "1px solid #d6d3d1" }}
                />
              </label>
            </div>
          </div>

          {q.isPending ? (
            <p style={{ padding: "24px 0", color: "#78716c" }}>Loading report records…</p>
          ) : q.isError ? (
            <p role="alert" className="error">
              {q.error.message}
            </p>
          ) : activeTab === "transactions" ? (
            <div style={{ overflowX: "auto" }}>
              {/* Top Summary Bar & Filter Actions */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 12,
                  marginBottom: 12,
                }}
              >
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "#f8fafc",
                      border: "1px solid #cbd5e1",
                      borderRadius: 8,
                      padding: "6px 12px",
                      fontSize: "0.82rem",
                      color: "#475569",
                    }}
                  >
                    <span style={{ color: "#64748b" }}>Records:</span>
                    <strong style={{ color: "#0f172a", fontWeight: 700 }}>
                      {summaryTotals.totalCount !== null
                        ? summaryTotals.totalCount
                        : `${serverOffset + data.length}${hasMoreOnServer ? "+" : ""}`}
                    </strong>
                  </div>
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      borderRadius: 8,
                      padding: "6px 12px",
                      fontSize: "0.82rem",
                      color: "#1e40af",
                    }}
                  >
                    <span>Billed:</span>
                    <strong style={{ fontWeight: 750 }}>{rupees(summaryTotals.billed)}</strong>
                  </div>
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "#f0fdf4",
                      border: "1px solid #86efac",
                      borderRadius: 8,
                      padding: "6px 12px",
                      fontSize: "0.82rem",
                      color: "#166534",
                    }}
                  >
                    <span>Collections:</span>
                    <strong style={{ fontWeight: 750 }}>{rupees(summaryTotals.collections)}</strong>
                  </div>
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      borderRadius: 8,
                      padding: "6px 12px",
                      fontSize: "0.82rem",
                      color: "#991b1b",
                    }}
                  >
                    <span>Outflows:</span>
                    <strong style={{ fontWeight: 750 }}>{rupees(summaryTotals.outflows)}</strong>
                  </div>
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "#fffbeb",
                      border: "1px solid #fde68a",
                      borderRadius: 8,
                      padding: "6px 12px",
                      fontSize: "0.82rem",
                      color: "#92400e",
                    }}
                  >
                    <span>Transfers:</span>
                    <strong style={{ fontWeight: 750 }}>{rupees(summaryTotals.transfers)}</strong>
                  </div>
                </div>

                {(txColNo || txColDate || txColType || txColCategory || txColAmount || txColStatus || txColNote) && (
                  <button
                    type="button"
                    onClick={() => {
                      setTxColNo("");
                      setTxColDate("");
                      setTxColType("");
                      setTxColCategory("");
                      setTxColAmount("");
                      setTxColStatus("");
                      setTxColNote("");
                      setOffset(0);
                    }}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#dc2626",
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: "pointer",
                      textDecoration: "underline",
                    }}
                  >
                    Clear column filters
                  </button>
                )}
              </div>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ textAlign: "left", padding: "10px 12px", fontWeight: 700, fontSize: 13, color: "#475569" }}>
                      NO
                    </th>
                    <th style={{ textAlign: "left", padding: "10px 12px", fontWeight: 700, fontSize: 13, color: "#475569" }}>
                      DATE
                    </th>
                    <th style={{ textAlign: "left", padding: "10px 12px", fontWeight: 700, fontSize: 13, color: "#475569" }}>
                      TYPE
                    </th>
                    <th style={{ textAlign: "left", padding: "10px 12px", fontWeight: 700, fontSize: 13, color: "#475569" }}>
                      CATEGORY / PERSON
                    </th>
                    <th className="money-cell" style={{ textAlign: "right", padding: "10px 12px", fontWeight: 700, fontSize: 13, color: "#475569" }}>
                      AMOUNT
                    </th>
                    <th style={{ textAlign: "left", padding: "10px 12px", fontWeight: 700, fontSize: 13, color: "#475569" }}>
                      STATUS
                    </th>
                    <th style={{ textAlign: "center", padding: "10px 12px", fontWeight: 700, fontSize: 13, color: "#475569", width: 70 }}>
                      NOTE
                    </th>
                  </tr>

                  {/* Search & Filter Row Directly Below Headers */}
                  <tr style={{ background: "#f1f5f9", borderBottom: "2px solid #cbd5e1" }}>
                    <th style={{ padding: "6px 8px" }}>
                      <input
                        type="search"
                        placeholder="Search #…"
                        value={txColNo}
                        onChange={(e) => {
                          setTxColNo(e.target.value);
                          setOffset(0);
                        }}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: 12,
                          borderRadius: 6,
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                        }}
                      />
                    </th>
                    <th style={{ padding: "6px 8px" }}>
                      <input
                        type="search"
                        placeholder="Search date…"
                        value={txColDate}
                        onChange={(e) => {
                          setTxColDate(e.target.value);
                          setOffset(0);
                        }}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: 12,
                          borderRadius: 6,
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                        }}
                      />
                    </th>
                    <th style={{ padding: "6px 8px" }}>
                      <select
                        value={txColType}
                        onChange={(e) => {
                          setTxColType(e.target.value);
                          setOffset(0);
                        }}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: 12,
                          borderRadius: 6,
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                        }}
                      >
                        <option value="">All Types</option>
                        <option value="bill">Bill</option>
                        <option value="receipt_cash">Cash Receipt</option>
                        <option value="receipt_online">Online Receipt</option>
                        <option value="foods_receipt_cash">Foods Receipt Cash</option>
                        <option value="foods_receipt_online">Foods Receipt Online</option>
                        <option value="foods_receipt">Foods Receipt (All)</option>
                        <option value="sony_receipt_cash">Sony Receipt Cash</option>
                        <option value="sony_receipt_online">Sony Receipt Online</option>
                        <option value="sales_return">Sales Return</option>
                        <option value="expense">Expense</option>
                        <option value="salary">Salary</option>
                        <option value="staff">Staff Advance</option>
                        <option value="given">Loan Given</option>
                        <option value="borrowed">Loan Borrowed</option>
                        <option value="employee_receipt">Employee Receipt</option>
                        <option value="cash_handover">Cash Handover</option>
                        <option value="bank_deposit">Bank Deposit</option>
                        <option value="cash_transfer">Cash Transfer</option>
                        <option value="reversal">Reversal</option>
                      </select>
                    </th>
                    <th style={{ padding: "6px 8px" }}>
                      <input
                        type="search"
                        placeholder="Search category / person…"
                        value={txColCategory}
                        onChange={(e) => {
                          setTxColCategory(e.target.value);
                          setOffset(0);
                        }}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: 12,
                          borderRadius: 6,
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                        }}
                      />
                    </th>
                    <th style={{ padding: "6px 8px" }}>
                      <input
                        type="search"
                        placeholder="Search ₹…"
                        value={txColAmount}
                        onChange={(e) => {
                          setTxColAmount(e.target.value);
                          setOffset(0);
                        }}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: 12,
                          borderRadius: 6,
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          textAlign: "right",
                        }}
                      />
                    </th>
                    <th style={{ padding: "6px 8px" }}>
                      <select
                        value={txColStatus}
                        onChange={(e) => {
                          setTxColStatus(e.target.value);
                          setOffset(0);
                        }}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: 12,
                          borderRadius: 6,
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                        }}
                      >
                        <option value="">All Statuses</option>
                        <option value="Posted">Posted</option>
                        <option value="Settled">Settled</option>
                        <option value="Part-paid">Part-paid / credited</option>
                        <option value="Unpaid">Unpaid</option>
                        <option value="returned">Returned</option>
                        <option value="reversal">Reversal / Reversed</option>
                      </select>
                    </th>
                    <th style={{ padding: "6px 8px", width: 70 }}>
                      <input
                        type="search"
                        placeholder="Search note…"
                        value={txColNote}
                        onChange={(e) => {
                          setTxColNote(e.target.value);
                          setOffset(0);
                        }}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: 12,
                          borderRadius: 6,
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                        }}
                      />
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ textAlign: "center", padding: "28px 12px", color: "#64748b" }}>
                        No transactions match the selected filters
                      </td>
                    </tr>
                  ) : (
                    displayedRows.map((r, i) => (
                      <tr key={str(r.id) || i} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '10px 12px' }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            {r.id && onSelect ? (
                              <button
                                type="button"
                                className="text-link"
                                onClick={() => onSelect(str(r.id))}
                                style={{
                                  fontWeight: 700,
                                  color: '#2563eb',
                                  background: 'none',
                                  border: 'none',
                                  padding: 0,
                                  cursor: 'pointer',
                                  textDecoration: 'underline',
                                  fontFamily: 'inherit',
                                  fontSize: 'inherit',
                                }}
                              >
                                {str(r.no)}
                              </button>
                            ) : (
                              <span style={{ fontWeight: 600 }}>{str(r.no)}</span>
                            )}
                            <ActorBadge initial={str(r.actor_initial)} email={str(r.actor_email)} />
                          </div>
                        </td>
                        <td style={{ padding: '10px 12px', color: '#475569', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'flex', flexDirection: 'column' }}>
                            <span style={{ fontWeight: 600, color: '#0f172a' }}>{dateLabel(r.date)}</span>
                            {r.created_at ? (
                              <span style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                                {timeOnlyLabel(r.created_at)}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          {(() => {
                            const meta = resolveTransactionType(r);
                            return (
                              <span
                                className="badge"
                                style={{
                                  fontSize: 11,
                                  padding: "2px 8px",
                                  borderRadius: 4,
                                  background: meta.badgeStyle.background,
                                  color: meta.badgeStyle.color,
                                }}
                              >
                                {meta.label}
                              </span>
                            );
                          })()}
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <div style={{ display: 'flex', flexDirection: 'column' }}>
                            <span style={{ fontWeight: 600, color: '#0f172a' }}>{str(r.category)}</span>
                            {r.subtext ? (
                              <span style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                                {str(r.subtext)}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td
                          className="money-cell"
                          style={{
                            padding: '10px 12px',
                            textAlign: 'right',
                            fontWeight: 600,
                            color: String(r.amount ?? '').startsWith('-') ? '#dc2626' : '#0f172a',
                          }}
                        >
                          {str(r.amount)}
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <span
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              padding: '2px 8px',
                              borderRadius: 4,
                              background: r.reversed
                                ? '#fee2e2'
                                : r.returned
                                  ? '#ffedd5'
                                  : str(r.status).startsWith('Settled')
                                    ? '#dcfce7'
                                    : str(r.status).startsWith('Unpaid')
                                      ? '#fef9c3'
                                      : '#f1f5f9',
                              color: r.reversed
                                ? '#dc2626'
                                : r.returned
                                  ? '#c2410c'
                                  : str(r.status).startsWith('Settled')
                                    ? '#166534'
                                    : str(r.status).startsWith('Unpaid')
                                      ? '#854d0e'
                                      : '#334155',
                            }}
                          >
                            {str(r.status)}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <NoteTooltip text={str(r.note ?? "")} />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <Table
              rows={displayedRows.map((r) => ({
                ...r,
                salesman_id:
                  arr(masters.salesmen).find((s) => s.id === r.salesman_id)?.name ??
                  r.salesman_id,
                salesman_name:
                  r.salesman_name ??
                  arr(masters.salesmen).find((s) => s.id === r.salesman_id)?.name ??
                  '—',
                reverses: r.reverses ? str(r.reverses) : '—',
                reversed: r.reversed ? 'Yes' : 'No',
              }))}
              columns={getColumns()}
            />
          )}

          {exportStatus && (
            <p className="notice success" role="status" style={{ marginTop: 12 }}>
              {exportStatus}
            </p>
          )}

          {/* Pagination bar */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginTop: 18,
              paddingTop: 14,
              borderTop: '1px solid #f5f5f4',
            }}
          >
            {isChunkedTab ? (
              <>
                <span style={{ fontSize: '0.85rem', color: '#78716c' }}>
                  Records {displayedRows.length === 0 ? 0 : offset + 1}–{offset + displayedRows.length}
                  {hasMoreOnServer ? "+" : ` of ${serverOffset + data.length}`}
                </span>
                <div className="pagination" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <Button
                    className="secondary"
                    disabled={offset === 0 || q.isFetching}
                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                  >
                    Previous
                  </Button>
                  <Button
                    className="secondary"
                    disabled={!hasNextTxPage || q.isFetching}
                    onClick={() => setOffset(offset + PAGE_SIZE)}
                  >
                    {q.isFetching ? "Loading…" : "Next"}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <span style={{ fontSize: '0.85rem', color: '#78716c' }}>
                  Showing page {offset / 100 + 1} ({data.length} records)
                </span>
                <div className="pagination" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <Button
                    className="secondary"
                    disabled={!offset}
                    onClick={() => setOffset(Math.max(0, offset - 100))}
                  >
                    Previous
                  </Button>
                  <Button
                    className="secondary"
                    disabled={data.length < 100}
                    onClick={() => setOffset(offset + 100)}
                  >
                    Next
                  </Button>
                </div>
              </>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

export function BookExplorer({
  masters,
  date,
  onSelect,
}: {
  masters: Row;
  date: string;
  onSelect?: (id: string) => void;
}) {
  const [accountId, setAccount] = useState(""),
    [from, setFrom] = useState(date),
    [to, setTo] = useState(date),
    [offset, setOffset] = useState(0);
  useEffect(() => {
    setFrom(date);
    setTo(date);
    setOffset(0);
  }, [date]);
  const activeAccounts = arr(masters.accounts).filter((a) => a.active !== false);
  const selected = accountId || str(activeAccounts[0]?.id ?? arr(masters.accounts)[0]?.id),
    q = useQuery({
      queryKey: ["book", selected, from, to, offset],
      queryFn: () =>
        api(`books/${selected}?from=${from}&to=${to}&offset=${offset}`),
      enabled: !!selected,
    });
  return (
    <section className="panel">
      <h2>Cash & bank account book</h2>
      <div className="report-filters">
        <Field label="Custody / bank account">
          <select
            value={selected}
            onChange={(e) => {
              setAccount(e.target.value);
              setOffset(0);
            }}
          >
            {activeAccounts.map((a) => (
              <option key={str(a.id)} value={str(a.id)}>
                {str(a.name)} · {str(a.holder)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="From">
          <input
            type="date"
            value={from}
            onChange={(e) => {
              const val = e.target.value;
              setFrom(val);
              if (val && to && val > to) setTo(val);
              setOffset(0);
            }}
          />
        </Field>
        <Field label="To">
          <input
            type="date"
            value={to}
            onChange={(e) => {
              const val = e.target.value;
              setTo(val);
              if (val && from && val < from) setFrom(val);
              setOffset(0);
            }}
          />
        </Field>
      </div>
      {q.isError ? (
        <p className="error">{q.error.message}</p>
      ) : q.data ? (
        <>
          <div className="review-balances">
            <p>
              Brought forward <b>{rupees(q.data.opening)}</b>
            </p>
            <p>
              Ending book balance <b>{rupees(q.data.ending)}</b>
            </p>
          </div>
          <Table
            rows={arr(q.data.entries)}
            columns={[
              ["date", "Date"],
              ["number", "Record"],
              ["kind", "Type"],
              ["inflow", "Money in", true],
              ["outflow", "Money out", true],
              ["balance", "Running book", true],
            ]}
            cellRenderers={{
              number: (r) => (
                <DocLink
                  id={str(r.id)}
                  number={str(r.number)}
                  onSelect={onSelect}
                />
              ),
            }}
          />
          <div className="pagination">
            <Button
              disabled={!offset}
              onClick={() => setOffset(Math.max(0, offset - 100))}
            >
              Previous
            </Button>
            <Button
              disabled={arr(q.data.entries).length < 100}
              onClick={() => setOffset(offset + 100)}
            >
              Next
            </Button>
          </div>
        </>
      ) : (
        <p>Loading account book…</p>
      )}
    </section>
  );
}

export function ItcExportPage({
  initialDate,
  onClose,
  onSelect,
}: {
  initialDate: string;
  onClose: () => void;
  onSelect?: (id: string) => void;
}) {
  const exportSectionRef = useRef<HTMLElement>(null);
  const [exportDate, setExportDate] = useState(initialDate);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    exportSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const billsQuery = useQuery({
    queryKey: ["itc-bills", exportDate],
    queryFn: () => api(`itc/bills?date=${exportDate}`, rowsSchema),
  });

  const bills = billsQuery.data ?? [];

  // When bills load, by default select all bills
  useEffect(() => {
    if (billsQuery.data) {
      setSelectedIds(new Set(billsQuery.data.map((b) => str(b.id))));
    }
  }, [billsQuery.data]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (selectedIds.size === bills.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(bills.map((b) => str(b.id))));
    }
  };

  const handleExport = async () => {
    if (selectedIds.size === 0) {
      alert("Please select at least one bill to export.");
      return;
    }
    setExporting(true);
    try {
      const billsParam = Array.from(selectedIds).join(",");
      const res = await fetch(`/api/v1/export/itc?date=${exportDate}&bills=${encodeURIComponent(billsParam)}`);
      if (!res.ok) {
        alert("Failed to export ITC file. Please try again.");
        return;
      }
      const blob = await res.blob();
      const contentDisposition = res.headers.get("content-disposition");
      let downloadFilename = `itc_export_${exportDate}.zip`;
      if (contentDisposition) {
        const match = contentDisposition.match(/filename=["']?([^"';]+)["']?/i);
        if (match && match[1]) {
          downloadFilename = match[1];
        }
      }
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = downloadFilename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "Error exporting ITC file");
    } finally {
      setExporting(false);
    }
  };

  return (
    <section ref={exportSectionRef} id="itc-export-section" className="panel" style={{ padding: "20px 24px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20, color: "#0f172a" }}>Export ITC Order Upload Files</h2>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            Generate zip containing pre-formatted ITC order Excel / CSV files formatted for direct company upload.
          </p>
        </div>
        <Button className="secondary" onClick={onClose}>
          ✕ Close
        </Button>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20 }}>
        <label style={{ fontSize: 13, fontWeight: 600, color: "#334155" }}>Business Date:</label>
        <input
          type="date"
          value={exportDate}
          onChange={(e) => setExportDate(e.target.value)}
          style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 13 }}
        />
        <Button
          className="primary"
          disabled={exporting || bills.length === 0 || selectedIds.size === 0}
          onClick={handleExport}
          style={{ marginLeft: "auto" }}
        >
          {exporting ? "Generating Export…" : `Export Selected (${selectedIds.size})`}
        </Button>
      </div>

      {billsQuery.isLoading ? (
        <p>Loading bills for {exportDate}…</p>
      ) : bills.length === 0 ? (
        <Empty text={`No unreversed cigarette bills found for ${exportDate}.`} />
      ) : (
        <div className="table-scroll">
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ background: "#f8fafc", textAlign: "left", borderBottom: "2px solid #e2e8f0" }}>
                <th style={{ padding: "10px 12px", width: 40 }}>
                  <input
                    type="checkbox"
                    checked={selectedIds.size === bills.length && bills.length > 0}
                    onChange={toggleAll}
                  />
                </th>
                <th style={{ padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#64748b" }}>BILL #</th>
                <th style={{ padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#64748b" }}>TIME</th>
                <th style={{ padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#64748b" }}>SALESMAN</th>
                <th style={{ padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#64748b" }}>CUSTOMER / ROUTE</th>
                <th style={{ padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#64748b" }}>TYPE</th>
                <th style={{ padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#64748b", textAlign: "right" }}>ITEMS</th>
                <th style={{ padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#64748b", textAlign: "right" }}>AMOUNT</th>
              </tr>
            </thead>
            <tbody>
              {bills.map((b) => {
                const isSelected = selectedIds.has(str(b.id));
                return (
                  <tr
                    key={str(b.id)}
                    style={{
                      borderBottom: "1px solid #f1f5f9",
                      background: isSelected ? "#f0fdf4" : "#ffffff",
                      cursor: "pointer",
                    }}
                    onClick={() => toggleSelect(str(b.id))}
                  >
                    <td style={{ padding: "10px 12px" }} onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleSelect(str(b.id))}
                      />
                    </td>
                    <td style={{ padding: "10px 12px" }}>
                      <DocLink
                        id={str(b.id)}
                        number={str(b.number)}
                        onSelect={onSelect}
                        style={{ fontWeight: 600, color: "#2563eb" }}
                      />
                    </td>
                    <td style={{ padding: "10px 12px", fontSize: 12, color: "#64748b", whiteSpace: "nowrap" }}>
                      {b.created_at ? timeOnlyLabel(b.created_at) : "—"}
                    </td>
                    <td style={{ padding: "10px 12px", color: "#0f172a" }}>
                      {str(b.salesman_name)} ({str(b.salesman_code)})
                    </td>
                    <td style={{ padding: "10px 12px", color: "#475569" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span>{str(b.customer_name || b.beat_name || "Retail Pool")}</span>
                        {b.is_gst ? (
                          <span
                            style={{
                              fontSize: "0.68rem",
                              fontWeight: 700,
                              padding: "1px 5px",
                              borderRadius: 4,
                              backgroundColor: "#fef3c7",
                              color: "#92400e",
                              border: "1px solid #fde68a",
                            }}
                          >
                            GST
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td style={{ padding: "10px 12px" }}>
                      <span className="badge">{str(b.bill_type)}</span>
                    </td>
                    <td style={{ padding: "10px 12px", textAlign: "right" }}>
                      {str(b.lines_count)} lines
                    </td>
                    <td className="money-cell" style={{ padding: "10px 12px", textAlign: "right", fontWeight: 700 }}>
                      {rupees(b.amount)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ─── Public Receipt / Document Viewer (for WhatsApp links) ───────────────────
export function PublicDocumentView({ docId, token }: { docId: string; token: string }) {
  const [data, setData] = useState<Row | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    async function load() {
      try {
        const res = await fetch(`/api/v1/public/documents/${docId}?token=${token}`);
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.message || "Invalid or expired document link");
        }
        const json = await res.json();
        setData(json);
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : "Failed to load document");
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [docId, token]);

  if (loading) {
    return (
      <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: "100vh", fontFamily: "sans-serif", color: "#64748b" }}>
        Loading document…
      </div>
    );
  }

  if (error || !data) {
    return (
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center", minHeight: "100vh", fontFamily: "sans-serif", padding: 20, textAlign: "center" }}>
        <h2 style={{ color: "#ef4444", marginBottom: 8 }}>Unable to View Document</h2>
        <p style={{ color: "#64748b", maxWidth: 400 }}>{error || "This document link is not recognized or may have expired."}</p>
      </div>
    );
  }

  const d = data;
  const docData = (d.data ?? {}) as Row;
  const isEmployeeVoucher =
    d.kind === "salary" ||
    d.kind === "employee_receipt" ||
    (d.kind === "loan" && docData.direction === "staff") ||
    (d.kind === "expense" && str(docData.category).startsWith("Employee"));

  const lines = arr(d.lines);
  const businessName = str(d.business_name ?? docData.businessName ?? "Annapurna Sales Corporation");
  const businessAddress = str((docData.businessProfile as Row | undefined)?.address ?? "");

  return (
    <div style={{ maxWidth: 800, margin: "0 auto", padding: "20px 16px", fontFamily: "system-ui, -apple-system, sans-serif" }}>
      {/* Top Action Bar */}
      <div className="no-print" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, paddingBottom: 14, borderBottom: "1px solid #e2e8f0" }}>
        <div>
          <span style={{ fontSize: 13, fontWeight: 700, color: "#16a34a", background: "#f0fdf4", padding: "4px 10px", borderRadius: 6 }}>
            ✓ Official Digital Record
          </span>
        </div>
        <button
          onClick={() => {
            let styleEl = document.getElementById("dynamic-print-page-style") as HTMLStyleElement | null;
            if (!styleEl) {
              styleEl = document.createElement("style");
              styleEl.id = "dynamic-print-page-style";
              document.head.appendChild(styleEl);
            }
            styleEl.innerHTML = `@media print { @page { size: A4 portrait; margin: 6mm 8mm; } }`;
            window.print();
          }}
          style={{
            background: "#0f172a",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            padding: "8px 16px",
            fontSize: 13,
            fontWeight: 600,
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Printer size={15} /> Print / Save PDF
        </button>
      </div>

      {/* Main Document Box */}
      <div
        className="print-document"
        style={{
          background: "#fff",
          border: "2px solid #0f172a",
          borderRadius: 8,
          padding: "24px 28px",
          boxShadow: "0 2px 8px rgba(0,0,0,0.06)",
        }}
      >
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", borderBottom: "2px solid #0f172a", paddingBottom: 16, marginBottom: 20 }}>
          <div>
            <h1 style={{ margin: "0 0 4px", fontSize: 22, fontWeight: 800, color: "#0f172a" }}>
              {businessName}
            </h1>
            {Boolean(businessAddress) && <p style={{ margin: 0, fontSize: 12, color: "#475569" }}>{businessAddress}</p>}
          </div>
          <div style={{ textAlign: "right" }}>
            <span style={{ background: "#0f172a", color: "#fff", padding: "4px 12px", borderRadius: 4, fontSize: 13, fontWeight: 700, textTransform: "uppercase" }}>
              {str(d.kind)} #{str(d.number)}
            </span>
            <p style={{ margin: "6px 0 0", fontSize: 13, color: "#475569", fontWeight: 600 }}>
              Date: {dateLabel(d.business_date)}
            </p>
          </div>
        </div>

        {/* Reversal Banner if cancelled */}
        {Boolean(d.reversed) && (
          <div style={{ background: "#fee2e2", border: "1px solid #f87171", borderRadius: 6, padding: "10px 14px", marginBottom: 18, color: "#b91c1c", fontWeight: 700, fontSize: 13 }}>
            ⚠️ CANCELLED / REVERSED RECORD
            {Boolean(docData.reason) && <div style={{ fontWeight: 400, marginTop: 4 }}>Reason: {str(docData.reason)}</div>}
          </div>
        )}

        {/* Party Particulars */}
        <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 6, padding: "14px 18px", marginBottom: 20 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px 20px" }}>
            <div>
              <span style={{ fontSize: 11, textTransform: "uppercase", color: "#64748b", fontWeight: 700, display: "block" }}>
                {isEmployeeVoucher ? "Employee" : "Salesman / Party"}
              </span>
              <strong style={{ fontSize: 15, color: "#0f172a" }}>
                {str(d.salesman_name || d.employee_name || docData.salesmanName || docData.employeeName || "-")}
              </strong>
            </div>
            {Boolean(docData.customerName) && (
              <div>
                <span style={{ fontSize: 11, textTransform: "uppercase", color: "#64748b", fontWeight: 700, display: "block" }}>
                  Customer
                </span>
                <strong style={{ fontSize: 15, color: "#0f172a" }}>
                  {str(docData.customerName)}
                </strong>
              </div>
            )}
            <div>
              <span style={{ fontSize: 11, textTransform: "uppercase", color: "#64748b", fontWeight: 700, display: "block" }}>
                Total Amount
              </span>
              <strong style={{ fontSize: 18, color: "#047857" }}>
                {rupees(d.amount)}
              </strong>
            </div>
            {d.kind === "receipt" && (
              <div>
                <span style={{ fontSize: 11, textTransform: "uppercase", color: "#64748b", fontWeight: 700, display: "block" }}>
                  Payment Mode
                </span>
                <span style={{ fontSize: 14, color: "#1e293b", fontWeight: 600 }}>
                  {str(docData.method || "Cash").toUpperCase()} {docData.reference ? `(Ref: ${str(docData.reference)})` : ""}
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Line Items Table (if any) */}
        {lines.length > 0 && (
          <div style={{ marginBottom: 20 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ background: "#f1f5f9", borderBottom: "2px solid #cbd5e1" }}>
                  <th style={{ padding: "8px 10px", textAlign: "left" }}>Product</th>
                  <th style={{ padding: "8px 10px", textAlign: "right" }}>Qty</th>
                  <th style={{ padding: "8px 10px", textAlign: "left" }}>Unit</th>
                  <th style={{ padding: "8px 10px", textAlign: "right" }}>Rate</th>
                  <th style={{ padding: "8px 10px", textAlign: "right" }}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => {
                  const snap = (l.snapshot as Row) || {};
                  return (
                    <tr key={str(l.id)} style={{ borderBottom: "1px solid #e2e8f0" }}>
                      <td style={{ padding: "8px 10px", fontWeight: 500 }}>{str(snap.name || "Item")}</td>
                      <td style={{ padding: "8px 10px", textAlign: "right" }}>{str(l.quantity)}</td>
                      <td style={{ padding: "8px 10px" }}>{str(snap.unit || "unit")}</td>
                      <td style={{ padding: "8px 10px", textAlign: "right" }}>{rupees(snap.rate || snap.masterRate || "0")}</td>
                      <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: 600 }}>{rupees(l.amount)}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{ borderTop: "2px solid #cbd5e1", background: "#f8fafc" }}>
                  <td colSpan={4} style={{ padding: "10px", fontWeight: 700, textAlign: "right" }}>Total:</td>
                  <td style={{ padding: "10px", fontWeight: 800, textAlign: "right", color: "#0f172a", fontSize: 15 }}>
                    {rupees(d.amount)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}

        {/* Balance & Account Summary (Bills & Receipts) */}
        {d.kind === "bill" && (
          <div style={{ background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: 6, padding: "14px 18px", margin: "18px 0" }}>
            <h4 style={{ margin: "0 0 10px", fontSize: 13, textTransform: "uppercase", color: "#334155", letterSpacing: 0.5 }}>
              Account Summary at Issue
            </h4>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12 }}>
              {docData.previousBalance !== undefined && (
                <div>
                  <span style={{ fontSize: 11, color: "#64748b", display: "block" }}>Previous Balance</span>
                  <strong style={{ fontSize: 14, color: "#0f172a" }}>{rupees(docData.previousBalance)}</strong>
                </div>
              )}
              <div>
                <span style={{ fontSize: 11, color: "#64748b", display: "block" }}>Current Bill Value</span>
                <strong style={{ fontSize: 14, color: "#0f172a" }}>{rupees(d.amount)}</strong>
              </div>
              {Boolean(docData.cashConfirmed && Number(docData.cashConfirmed) > 0) && (
                <div>
                  <span style={{ fontSize: 11, color: "#15803d", display: "block" }}>Cash Paid</span>
                  <strong style={{ fontSize: 14, color: "#15803d" }}>{rupees(docData.cashConfirmed)}</strong>
                </div>
              )}
              {Boolean(docData.onlineConfirmed && Number(docData.onlineConfirmed) > 0) && (
                <div>
                  <span style={{ fontSize: 11, color: "#15803d", display: "block" }}>Online Paid</span>
                  <strong style={{ fontSize: 14, color: "#15803d" }}>{rupees(docData.onlineConfirmed)}</strong>
                </div>
              )}
              {!docData.cashConfirmed && !docData.onlineConfirmed && docData.confirmed !== undefined && Number(docData.confirmed) > 0 && (
                <div>
                  <span style={{ fontSize: 11, color: "#15803d", display: "block" }}>On-spot Paid</span>
                  <strong style={{ fontSize: 14, color: "#15803d" }}>{rupees(docData.confirmed)}</strong>
                </div>
              )}
              {docData.issueBalance !== undefined && (
                <div>
                  <span style={{ fontSize: 11, color: "#0f172a", fontWeight: 700, display: "block" }}>Balance at Issue</span>
                  <strong style={{ fontSize: 15, color: "#0f172a" }}>{rupees(docData.issueBalance)}</strong>
                </div>
              )}
            </div>
          </div>
        )}

        {d.kind === "receipt" && (
          <div style={{ background: "#f0fdf4", border: "1px solid #86efac", borderRadius: 6, padding: "14px 18px", margin: "18px 0" }}>
            <h4 style={{ margin: "0 0 10px", fontSize: 13, textTransform: "uppercase", color: "#166534", letterSpacing: 0.5 }}>
              Payment & Dues Impact
            </h4>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12 }}>
              {docData.previousBalance !== undefined && (
                <div>
                  <span style={{ fontSize: 11, color: "#475569", display: "block" }}>Balance Before</span>
                  <strong style={{ fontSize: 14, color: "#0f172a" }}>{rupees(docData.previousBalance)}</strong>
                </div>
              )}
              <div>
                <span style={{ fontSize: 11, color: "#166534", display: "block" }}>Amount Received</span>
                <strong style={{ fontSize: 14, color: "#16a34a" }}>{rupees(docData.currentAmountReceived ?? d.amount)}</strong>
              </div>
              {docData.overallOutstanding !== undefined && (
                <div>
                  <span style={{ fontSize: 11, color: "#0f172a", fontWeight: 700, display: "block" }}>Updated Outstanding</span>
                  <strong style={{ fontSize: 16, color: "#0f172a" }}>{rupees(docData.overallOutstanding)}</strong>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Pending Online Claims at Issue / Open Claims */}
        {(() => {
          const claims = arr(d.openClaims);
          if (claims.length === 0 && (!docData.pendingAtIssue || Number(docData.pendingAtIssue) === 0)) return null;
          return (
            <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 6, padding: "12px 16px", margin: "14px 0" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: claims.length > 0 ? 8 : 0 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: "#92400e", textTransform: "uppercase" }}>
                  ⏳ Pending Online Claims (Awaiting Bank Verification)
                </span>
                {docData.pendingAtIssue !== undefined && (
                  <strong style={{ fontSize: 13, color: "#b45309" }}>
                    Total: {rupees(docData.pendingAtIssue)}
                  </strong>
                )}
              </div>
              {claims.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                  {claims.map((c) => (
                    <div key={str(c.id)} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#78350f", background: "#fef3c7", padding: "6px 10px", borderRadius: 4 }}>
                      <span>
                        • {dateLabel(c.actual_date)} — Ref: <b>{str(c.reference || "Online Transfer")}</b>
                      </span>
                      <b>{rupees(c.amount)}</b>
                    </div>
                  ))}
                </div>
              )}
              <small style={{ display: "block", marginTop: 6, fontSize: 11, color: "#a16207" }}>
                * Dues will be credited to salesman's ledger upon bank statement verification.
              </small>
            </div>
          );
        })()}

        {/* Balance & Notes */}
        {Boolean(docData.note) && (
          <p style={{ fontSize: 13, color: "#475569", margin: "14px 0 0" }}>
            <b>Note:</b> {str(docData.note)}
          </p>
        )}

        <div style={{ marginTop: 28, paddingTop: 14, borderTop: "1px dashed #cbd5e1", textAlign: "center", fontSize: 11, color: "#94a3b8" }}>
          Generated by Annapurna Sales Corporation · Official operational record
        </div>
      </div>
    </div>
  );
}
