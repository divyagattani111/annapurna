import React, { useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, AlertTriangle, Landmark, Clock, ShieldCheck, Users } from "lucide-react";
import { D, dateLabel, formatCents, rupees, str } from "../utils/helpers";
import {
  NoteDenominationCounter,
  computeDenominationTotalCents,
  hasAnyDenominationInput,
  type DenominationCounts,
} from "./NoteDenominationCounter";

export interface RojmelLeftItem {
  id: string;
  no: string;
  time: string;
  created_at?: string;
  division: string;
  party: string;
  label: string;
  amount: string;
  note: string;
  docId?: string;
}

export interface RojmelRightItem {
  id: string;
  no: string;
  time: string;
  created_at?: string;
  division: string;
  category: "online" | "due" | "return" | "route_held" | "expense" | "salary" | "deposit" | "refund" | "other";
  party: string;
  label: string;
  amount: string;
  note: string;
  docId?: string;
}

function parseRojmelTimestampMs(ts?: string): number {
  if (!ts) return Number.NaN;
  const normalized = ts.trim().replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  return Date.parse(normalized);
}

function sortRojmelByTime<T extends { created_at?: string; time: string }>(
  items: T[],
  order: "asc" | "desc",
): T[] {
  return [...items].sort((a, b) => {
    const aMs = parseRojmelTimestampMs(a.created_at);
    const bMs = parseRojmelTimestampMs(b.created_at);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
      return order === "asc" ? aMs - bMs : bMs - aMs;
    }
    const aKey = a.created_at ?? (a.time && a.time !== "--:--" ? a.time : "");
    const bKey = b.created_at ?? (b.time && b.time !== "--:--" ? b.time : "");
    if (!aKey && !bKey) return 0;
    if (!aKey) return 1;
    if (!bKey) return -1;
    return order === "asc"
      ? aKey > bKey ? 1 : aKey < bKey ? -1 : 0
      : aKey < bKey ? 1 : aKey > bKey ? -1 : 0;
  });
}

export interface SalesmanLedgerRow {
  salesman_id: string;
  salesman_name: string;
  salesman_code: string;
  opening_due: string;
  billed_today: string;
  returned_today: string;
  cash_collected: string;
  online_collected: string;
  other_adjustments?: string;
  pending_online?: string;
  closing_due: string;
}

export interface BankAccountSummaryRow {
  account_id: string;
  account_name: string;
  holder: string;
  opening: string;
  inflows: string;
  outflows: string;
  closing: string;
}

export interface BankOtherInflowItem {
  id: string;
  no: string;
  time: string;
  kind: string;
  account_name: string;
  party: string;
  amount: string;
  note: string;
}

export interface PendingClaimRow {
  id: string;
  party: string;
  division: string;
  amount: string;
  reference: string;
  actual_date: string;
  account_name: string;
}

export interface PendingRouteBalanceRow {
  account_id: string;
  account_name: string;
  type: string;
  balance: string;
}

export interface DayLedgerData {
  date: string;
  is_closed: boolean;
  cash_summary?: {
    opening?: string;
    inflows?: string;
    outflows?: string;
    bank_deposits?: string;
    expected?: string;
    counted?: string | null;
    difference?: string | null;
    close_reason?: string | null;
  };
  rojmel_left?: RojmelLeftItem[];
  rojmel_right?: RojmelRightItem[];
  rojmel_summary?: {
    left_total?: string;
    right_total?: string;
    expected_cash?: string;
    matches_cash_drawer?: boolean;
  };
  bank_accounts_summary?: BankAccountSummaryRow[];
  bank_summary?: {
    opening?: string;
    inflows?: string;
    outflows?: string;
    closing?: string;
  };
  bank_other_inflows?: BankOtherInflowItem[];
  collections_summary?: {
    cigarettes_cash?: string;
    cigarettes_online?: string;
    foods_cash?: string;
    foods_online?: string;
    sony_cash?: string;
    sony_online?: string;
    hamali_online?: string;
    others_cash?: string;
    others_online?: string;
    total_cash?: string;
    total_online?: string;
  };
  outflows_summary?: {
    expenses_cash?: string;
    expenses_bank?: string;
    hamali_cash?: string;
    salaries_cash?: string;
    salaries_bank?: string;
    deposits_cash?: string;
    refunds_cash?: string;
    refunds_bank?: string;
    other_cash?: string;
    other_bank?: string;
    total_cash_outflows?: string;
    total_bank_outflows?: string;
  };
  sales_summary?: {
    gross_billed?: string;
    returns?: string;
    net_sales?: string;
  };
  integrity?: {
    doc_count?: number;
    total_debits?: string;
    total_credits?: string;
    balanced?: boolean;
  };
  unsettled_summary?: {
    pending_claims_count?: number;
    pending_claims_total?: string;
    pending_claims?: PendingClaimRow[];
    deposits_in_transit?: string;
    pending_route_balances?: PendingRouteBalanceRow[];
  };
  outflow_items?: Array<{
    id: string;
    no: string;
    time: string;
    method?: "cash" | "bank";
    category?: string;
    party: string;
    amount: string;
    note: string;
  }>;
  salesmen_ledger?: SalesmanLedgerRow[];
}

function DocRefCell({
  docId,
  no,
  time,
  onSelect,
}: {
  docId?: string;
  no: string;
  time: string;
  onSelect?: (id: string) => void;
}) {
  return (
    <>
      {docId && onSelect ? (
        <button
          type="button"
          className="no-print"
          onClick={() => onSelect(docId)}
          style={{
            background: "none",
            border: "none",
            padding: 0,
            color: "#0284c7",
            fontWeight: 600,
            cursor: "pointer",
            fontSize: 11.5,
            textAlign: "left",
          }}
        >
          {no}
        </button>
      ) : (
        <span className="no-print" style={{ fontWeight: 600, fontSize: 11.5, color: "#334155" }}>
          {no}
        </span>
      )}
      <span className="print-only" style={{ fontWeight: 600 }}>{no}</span>
      {time && <div style={{ fontSize: 10, color: "#94a3b8" }}>{time}</div>}
    </>
  );
}

const RIGHT_BADGE_STYLES: Record<RojmelRightItem["category"], { bg: string; fg: string; text: string }> = {
  online: { bg: "#eff6ff", fg: "#1d4ed8", text: "ONLINE" },
  due: { bg: "#fef3c7", fg: "#b45309", text: "DUE" },
  return: { bg: "#fee2e2", fg: "#b91c1c", text: "RETURN" },
  route_held: { bg: "#fff7ed", fg: "#c2410c", text: "ROUTE HELD" },
  expense: { bg: "#fee2e2", fg: "#991b1b", text: "EXPENSE" },
  salary: { bg: "#faf5ff", fg: "#7e22ce", text: "STAFF" },
  deposit: { bg: "#e0e7ff", fg: "#3730a3", text: "BANK DEP" },
  refund: { bg: "#fce7f3", fg: "#9d174d", text: "REFUND" },
  other: { bg: "#f1f5f9", fg: "#334155", text: "OTHER" },
};

export function RojmelSettlementSheet({
  d,
  selectedDate,
  onSelect,
  denomCounts,
  onDenomChange,
  onApplyDenomToClose,
}: {
  d: DayLedgerData;
  selectedDate: string;
  onSelect?: (id: string) => void;
  denomCounts: DenominationCounts;
  onDenomChange: (next: DenominationCounts, totalFormatted: string) => void;
  onApplyDenomToClose?: (totalFormatted: string) => void;
}) {
  const [rightFilter, setRightFilter] = useState<"all" | "online" | "due" | "cash_out">("all");
  const [leftSortOrder, setLeftSortOrder] = useState<"asc" | "desc">("asc");
  const [rightSortOrder, setRightSortOrder] = useState<"asc" | "desc">("asc");
  const [showDivisionsSummary, setShowDivisionsSummary] = useState(true);
  const [showDuesAndBankDetails, setShowDuesAndBankDetails] = useState(true);

  const leftItems = useMemo<RojmelLeftItem[]>(() => d?.rojmel_left ?? [], [d?.rojmel_left]);
  const rightItems = useMemo<RojmelRightItem[]>(() => d?.rojmel_right ?? [], [d?.rojmel_right]);

  const sortedLeftItems = useMemo(() => {
    const opening = leftItems.filter((item) => item.id === "opening-cash");
    const rest = leftItems.filter((item) => item.id !== "opening-cash");
    return [...opening, ...sortRojmelByTime(rest, leftSortOrder)];
  }, [leftItems, leftSortOrder]);

  const sortedRightItems = useMemo(
    () => sortRojmelByTime(rightItems, rightSortOrder),
    [rightItems, rightSortOrder],
  );

  const matchesRightFilter = (r: RojmelRightItem) => {
    if (rightFilter === "all") return true;
    if (rightFilter === "online") return r.category === "online";
    if (rightFilter === "due") return r.category === "due" || r.category === "return" || r.category === "route_held";
    return r.category === "expense" || r.category === "salary" || r.category === "deposit" || r.category === "refund" || r.category === "other";
  };

  const visibleRightCount = sortedRightItems.filter(matchesRightFilter).length;

  const leftTotal = D(str(d?.rojmel_summary?.left_total ?? "0.00"));
  const rightTotal = D(str(d?.rojmel_summary?.right_total ?? "0.00"));
  const expectedCash = D(str(d?.rojmel_summary?.expected_cash ?? d?.cash_summary?.expected ?? "0.00"));
  const matchesCashDrawer = d?.rojmel_summary?.matches_cash_drawer ?? true;

  // Live denomination total vs expected cash (just like the boxed difference on page 2 of the notebook)
  const hasDenom = hasAnyDenominationInput(denomCounts);
  const liveDenomTotal = hasDenom ? formatCents(computeDenominationTotalCents(denomCounts)) : null;
  const activeCountedStr = liveDenomTotal ?? (d.is_closed ? (d.cash_summary?.counted ?? null) : null);
  const activeDiff = activeCountedStr !== null ? D(activeCountedStr).minus(expectedCash) : null;

  // Salesmen table totals
  const salesmenRows = useMemo<SalesmanLedgerRow[]>(() => d?.salesmen_ledger ?? [], [d?.salesmen_ledger]);
  const salesmanTotals = useMemo(() => {
    let opening = D(0);
    let billed = D(0);
    let returned = D(0);
    let cash = D(0);
    let online = D(0);
    let adj = D(0);
    let closing = D(0);
    let pendingOnline = D(0);
    for (const s of salesmenRows) {
      opening = opening.plus(D(str(s.opening_due ?? "0")));
      billed = billed.plus(D(str(s.billed_today ?? "0")));
      returned = returned.plus(D(str(s.returned_today ?? "0")));
      cash = cash.plus(D(str(s.cash_collected ?? "0")));
      online = online.plus(D(str(s.online_collected ?? "0")));
      adj = adj.plus(D(str(s.other_adjustments ?? "0")));
      closing = closing.plus(D(str(s.closing_due ?? "0")));
      pendingOnline = pendingOnline.plus(D(str(s.pending_online ?? "0")));
    }
    return {
      opening: opening.toFixed(2),
      billed: billed.toFixed(2),
      returned: returned.toFixed(2),
      cash: cash.toFixed(2),
      online: online.toFixed(2),
      adj: adj.toFixed(2),
      closing: closing.toFixed(2),
      pendingOnline: pendingOnline.toFixed(2),
    };
  }, [salesmenRows]);

  const bankAccounts = d?.bank_accounts_summary ?? [];
  const bankOtherInflows = d?.bank_other_inflows ?? [];
  const bankOutflows = useMemo(
    () => (d?.outflow_items ?? []).filter((o) => o.method === "bank"),
    [d?.outflow_items],
  );
  const pendingClaims = d?.unsettled_summary?.pending_claims ?? [];
  const pendingRouteBalances = d?.unsettled_summary?.pending_route_balances ?? [];
  const depositsInTransit = str(d?.unsettled_summary?.deposits_in_transit ?? "0.00");

  const cashFormulaCards = [
    {
      title: "Opening Cash",
      value: rupees(d?.cash_summary?.opening ?? "0.00"),
      sub: "Morning till balance",
      bg: "#f8fafc",
      border: "#e2e8f0",
      titleColor: "#64748b",
      valColor: "#0f172a",
      subColor: "#94a3b8",
    },
    {
      title: "(+) Cash Inflows",
      value: `+${rupees(d?.cash_summary?.inflows ?? "0.00")}`,
      sub: "Collections received",
      bg: "#f0fdf4",
      border: "#bbf7d0",
      titleColor: "#166534",
      valColor: "#15803d",
      subColor: "#16a34a",
    },
    {
      title: "(−) Cash Outflows",
      value: `-${rupees(d?.cash_summary?.outflows ?? "0.00")}`,
      sub: "Expenses & salaries",
      bg: "#fef2f2",
      border: "#fecaca",
      titleColor: "#991b1b",
      valColor: "#b91c1c",
      subColor: "#dc2626",
    },
    {
      title: "(−) Bank Deposits",
      value: `-${rupees(d?.cash_summary?.bank_deposits ?? "0.00")}`,
      sub: "Cash sent to bank",
      bg: "#fff7ed",
      border: "#fed7aa",
      titleColor: "#9a3412",
      valColor: "#c2410c",
      subColor: "#ea580c",
    },
    {
      title: "(=) Expected Cash",
      value: rupees(d?.cash_summary?.expected ?? "0.00"),
      sub: "Drawer closing balance",
      bg: "#f0fdfa",
      border: "2px solid #0d9488",
      titleColor: "#0f766e",
      valColor: "#0f766e",
      subColor: "#0d9488",
    },
  ];

  const divisionCards = [
    {
      title: "🚬 Cigarettes (Manager / Retail)",
      primary: `Cash: ${rupees(d?.collections_summary?.cigarettes_cash ?? "0.00")}`,
      secondary: `UPI: ${rupees(d?.collections_summary?.cigarettes_online ?? "0.00")}`,
      color: "#15803d",
    },
    {
      title: "🍬 Foods Division",
      primary: `Cash: ${rupees(d?.collections_summary?.foods_cash ?? "0.00")}`,
      secondary: `UPI: ${rupees(d?.collections_summary?.foods_online ?? "0.00")}`,
      color: "#15803d",
    },
    {
      title: "📺 Sony Division",
      primary: `Cash: ${rupees(d?.collections_summary?.sony_cash ?? "0.00")}`,
      secondary: `UPI: ${rupees(d?.collections_summary?.sony_online ?? "0.00")}`,
      color: "#15803d",
    },
    {
      title: "👷 Hamali",
      primary: `Online In: ${rupees(d?.collections_summary?.hamali_online ?? "0.00")}`,
      secondary: `Cash Given: ${rupees(d?.outflows_summary?.hamali_cash ?? "0.00")}`,
      color: "#0284c7",
    },
    {
      title: "💼 Others & Recoveries",
      primary: `Cash: ${rupees(d?.collections_summary?.others_cash ?? "0.00")}`,
      secondary: `UPI: ${rupees(d?.collections_summary?.others_online ?? "0.00")}`,
      color: "#15803d",
    },
    {
      title: "⛽ Operating Expenses",
      primary: rupees(D(str(d?.outflows_summary?.expenses_cash ?? "0")).plus(D(str(d?.outflows_summary?.expenses_bank ?? "0"))).toFixed(2)),
      secondary: `Cash: ${rupees(d?.outflows_summary?.expenses_cash ?? "0.00")}${d?.outflows_summary?.expenses_bank && d.outflows_summary.expenses_bank !== "0.00" ? ` · Bank: ${rupees(d.outflows_summary.expenses_bank)}` : ""}`,
      color: "#b91c1c",
    },
    {
      title: "👥 Staff Wages & Advances",
      primary: rupees(D(str(d?.outflows_summary?.salaries_cash ?? "0")).plus(D(str(d?.outflows_summary?.salaries_bank ?? "0"))).toFixed(2)),
      secondary: `Cash: ${rupees(d?.outflows_summary?.salaries_cash ?? "0.00")}${d?.outflows_summary?.salaries_bank && d.outflows_summary.salaries_bank !== "0.00" ? ` · Bank: ${rupees(d.outflows_summary.salaries_bank)}` : ""}`,
      color: "#b91c1c",
    },
    {
      title: "🏦 Cash Deposited to Bank",
      primary: rupees(d?.outflows_summary?.deposits_cash ?? "0.00"),
      secondary: "Cash transferred to bank",
      color: "#c2410c",
    },
    {
      title: "↩️ Customer Refunds",
      primary: rupees(D(str(d?.outflows_summary?.refunds_cash ?? "0")).plus(D(str(d?.outflows_summary?.refunds_bank ?? "0"))).toFixed(2)),
      secondary: `Cash: ${rupees(d?.outflows_summary?.refunds_cash ?? "0.00")}${d?.outflows_summary?.refunds_bank && d.outflows_summary.refunds_bank !== "0.00" ? ` · Bank: ${rupees(d.outflows_summary.refunds_bank)}` : ""}`,
      color: "#b91c1c",
    },
  ];

  return (
    <div className="day-ledger-printable rojmel-sheet">
      {/* Printable Header */}
      <div className="print-only" style={{ marginBottom: 12, borderBottom: "2px solid #0f172a", paddingBottom: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end" }}>
          <div>
            <h1 style={{ fontSize: 16, margin: 0 }}>ROJMEL (BOOK FORMAT) — LOAD, DEDUCTIONS &amp; CASH MATCHING</h1>
            <p style={{ margin: "3px 0 0", fontSize: 11, color: "#475569" }}>
              Business Date: <strong>{dateLabel(selectedDate)}</strong> · Left (Opening + Bills + Collections) − Right (Online + Dues + Expenses + Bank) = Closing Cash
            </p>
          </div>
          <div style={{ textAlign: "right", fontSize: 11 }}>
            <strong>Status: {d.is_closed ? "CLOSED & LOCKED" : "OPEN"}</strong>
            {activeCountedStr && <div>Counted: {rupees(activeCountedStr)}</div>}
          </div>
        </div>
      </div>

      {/* SCREEN-ONLY TOP CASH FORMULA & OVERVIEW STRIP */}
      <div className="no-print" style={{ marginBottom: 16 }}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(165px, 1fr))",
            gap: 10,
            marginBottom: 12,
          }}
        >
          {cashFormulaCards.map((card) => (
            <div
              key={card.title}
              style={{
                background: card.bg,
                border: card.border.startsWith("2px") ? card.border : `1px solid ${card.border}`,
                borderRadius: 10,
                padding: "10px 13px",
              }}
            >
              <div style={{ fontSize: 10.5, fontWeight: 700, color: card.titleColor, textTransform: "uppercase", letterSpacing: 0.4 }}>
                {card.title}
              </div>
              <div style={{ fontSize: 18, fontWeight: 800, color: card.valColor, marginTop: 3 }}>
                {card.value}
              </div>
              <div style={{ fontSize: 10.5, color: card.subColor, marginTop: 2 }}>{card.sub}</div>
            </div>
          ))}

          <div
            style={{
              background: d.is_closed ? "#ecfdf5" : "#fffbeb",
              border: `1px solid ${d.is_closed ? "#a7f3d0" : "#fde68a"}`,
              borderRadius: 10,
              padding: "10px 13px",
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
              <strong style={{ fontSize: 11.5, color: d.is_closed ? "#065f46" : "#92400e", textTransform: "uppercase" }}>
                {d.is_closed ? "DAY CLOSED" : "DAY OPEN"}
              </strong>
            </div>
            {d.is_closed ? (
              <div style={{ fontSize: 11.5, color: "#047857", marginTop: 4 }}>
                Counted: <b>{rupees(d.cash_summary?.counted ?? d.cash_summary?.expected)}</b>
                {d.cash_summary?.difference && d.cash_summary?.difference !== "0.00" && (
                  <span style={{ color: "#b91c1c", marginLeft: 4 }}>
                    (Diff: {rupees(d.cash_summary.difference)})
                  </span>
                )}
              </div>
            ) : (
              <div style={{ fontSize: 11.5, color: "#b45309", marginTop: 4 }}>
                Physical note count pending
              </div>
            )}
          </div>
        </div>

        {/* Integrity + Gross/Net Sales Strip */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 12,
            padding: "9px 14px",
            background: d.integrity?.balanced === false ? "#fef2f2" : "#ffffff",
            border: `1px solid ${d.integrity?.balanced === false ? "#fecaca" : "#e2e8f0"}`,
            borderRadius: 10,
            fontSize: 12,
            marginBottom: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {d.integrity?.balanced === false ? (
              <AlertCircle size={16} style={{ color: "#ef4444" }} />
            ) : (
              <ShieldCheck size={16} style={{ color: "#10b981" }} />
            )}
            <span style={{ fontWeight: 600, color: d.integrity?.balanced === false ? "#b91c1c" : "#334155" }}>
              {d.integrity?.balanced === false
                ? `Ledger Discrepancy Alert on ${dateLabel(selectedDate)}`
                : `Double-Entry Balanced (${d.integrity?.doc_count ?? 0} docs · Debits = Credits: ${rupees(d.integrity?.total_debits ?? "0.00")})`}
            </span>
          </div>

          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
            <span>
              <span style={{ color: "#64748b" }}>Gross Bills: </span>
              <strong style={{ color: "#1e293b" }}>{rupees(d.sales_summary?.gross_billed ?? "0.00")}</strong>
            </span>
            <span>
              <span style={{ color: "#64748b" }}>Returns: </span>
              <strong style={{ color: "#b91c1c" }}>−{rupees(d.sales_summary?.returns ?? "0.00")}</strong>
            </span>
            <span>
              <span style={{ color: "#64748b" }}>Net Sales: </span>
              <strong style={{ color: "#0f766e" }}>{rupees(d.sales_summary?.net_sales ?? "0.00")}</strong>
            </span>
            <span>
              <span style={{ color: "#64748b" }}>Verified UPI: </span>
              <strong style={{ color: "#2563eb" }}>{rupees(d.collections_summary?.total_online ?? "0.00")}</strong>
            </span>
            {d.bank_summary && (
              <span>
                <span style={{ color: "#64748b" }}>Bank In / Closing: </span>
                <strong style={{ color: "#1e3a8a" }}>
                  +{rupees(d.bank_summary.inflows ?? "0.00")} / {rupees(d.bank_summary.closing ?? "0.00")}
                </strong>
              </span>
            )}
            <button
              type="button"
              onClick={() => setShowDivisionsSummary((prev) => !prev)}
              style={{
                background: "none",
                border: "none",
                padding: 0,
                color: "#0f766e",
                fontSize: 11.5,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              {showDivisionsSummary ? "Hide breakdown ▲" : "Division breakdown ▼"}
            </button>
          </div>
        </div>

        {showDivisionsSummary && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(195px, 1fr))",
              gap: 8,
            }}
          >
            {divisionCards.map((card) => (
              <div
                key={card.title}
                style={{
                  background: "#ffffff",
                  border: "1px solid #e7e5e4",
                  borderRadius: 8,
                  padding: "7px 11px",
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 700, color: "#44403c" }}>{card.title}</div>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: card.color, marginTop: 2 }}>{card.primary}</div>
                <div style={{ fontSize: 11, color: "#78716c" }}>{card.secondary}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* TOP ROJMEL EQUATION PROOF BAR */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 12,
          padding: "12px 16px",
          background: matchesCashDrawer ? "#f0fdfa" : "#fef2f2",
          border: `1px solid ${matchesCashDrawer ? "#99f6e4" : "#fecaca"}`,
          borderRadius: 10,
          marginBottom: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {matchesCashDrawer ? (
            <CheckCircle2 size={20} style={{ color: "#0f766e" }} />
          ) : (
            <AlertTriangle size={20} style={{ color: "#dc2626" }} />
          )}
          <div>
            <div style={{ fontSize: 13, fontWeight: 800, color: matchesCashDrawer ? "#0f766e" : "#991b1b" }}>
              ROJMEL BOOK EQUATION: LEFT − RIGHT = EXPECTED CLOSING CASH
            </div>
            <div style={{ fontSize: 13, color: "#1e293b", marginTop: 3 }}>
              <strong>Left ({rupees(leftTotal.toFixed(2))})</strong> −{" "}
              <strong>Right ({rupees(rightTotal.toFixed(2))})</strong> ={" "}
              <strong style={{ color: "#0f766e", fontSize: 15 }}>{rupees(expectedCash.toFixed(2))}</strong>
            </div>
          </div>
        </div>

        {/* Boxed Cash Difference (just like the boxed diff on notebook page 2) */}
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {activeDiff !== null && (
            <div
              style={{
                border: `2px solid ${activeDiff.isZero() ? "#16a34a" : "#0f172a"}`,
                background: activeDiff.isZero() ? "#f0fdf4" : "#fffbeb",
                padding: "5px 12px",
                borderRadius: 8,
                textAlign: "center",
              }}
            >
              <div style={{ fontSize: 10, fontWeight: 700, color: "#475569", textTransform: "uppercase" }}>
                Cash Difference
              </div>
              <div
                style={{
                  fontSize: 15,
                  fontWeight: 900,
                  color: activeDiff.isZero() ? "#15803d" : "#b91c1c",
                }}
              >
                {activeDiff.isZero()
                  ? "₹0.00 (Exact)"
                  : `${activeDiff.gt(0) ? "+" : ""}${rupees(activeDiff.toFixed(2))}`}
              </div>
            </div>
          )}

          <span
            style={{
              display: "inline-block",
              padding: "4px 10px",
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 800,
              background: d.is_closed ? "#dcfce7" : "#fef3c7",
              color: d.is_closed ? "#166534" : "#92400e",
            }}
          >
            {d.is_closed
              ? `CLOSED · Counted ${rupees(d.cash_summary?.counted ?? expectedCash.toFixed(2))}`
              : "OPEN · Count Pending"}
          </span>
        </div>
      </div>

      {/* TWO-SIDED NOTEBOOK ROJMEL: LEFT (JAMA / LOAD) VS RIGHT (KHARCH / DEDUCTIONS) */}
      <div
        className="rojmel-two-col"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(410px, 1fr))",
          gap: 16,
          alignItems: "stretch",
          marginBottom: 18,
        }}
      >
        {/* LEFT SIDE: OPENING + BILLS + OLD DUES + FOODS/SONY/OTHER RECEIPTS */}
        <div
          style={{
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: 12,
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div
            style={{
              background: "#f0fdf4",
              padding: "11px 16px",
              borderBottom: "1px solid #bbf7d0",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: 14, color: "#166534" }}>
                LEFT SIDE — OPENING, BILLS &amp; COLLECTIONS
              </h3>
              <small style={{ fontSize: 11, color: "#15803d" }}>
                Opening balance + today&apos;s bills + old dues + Foods/Sony/other gross receipts
              </small>
            </div>
            <div style={{ textAlign: "right", fontSize: 15, fontWeight: 800, color: "#15803d" }}>
              {rupees(leftTotal.toFixed(2))}
            </div>
          </div>

          <div
            className="no-print"
            style={{
              padding: "6px 12px",
              background: "#fafaf9",
              borderBottom: "1px solid #e7e5e4",
              display: "flex",
              justifyContent: "space-between",
              gap: 6,
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <span style={{ fontSize: 11, color: "#64748b" }}>Opening cash stays pinned first</span>
            <button
              type="button"
              onClick={() => setLeftSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
              title="Click to toggle sorting based on time"
              style={{
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                borderRadius: 6,
                color: "#334155",
                fontSize: 11,
                padding: "2px 8px",
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              Time: {leftSortOrder === "asc" ? "Morning first (AM → PM) ↑" : "Latest first (PM → AM) ↓"}
            </button>
          </div>

          <div className="rojmel-scroll-box" style={{ flex: 1 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#64748b" }}>
                  <th
                    style={{ padding: "6px 8px", textAlign: "left", cursor: "pointer", userSelect: "none" }}
                    onClick={() => setLeftSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
                    title="Click to sort based on time"
                  >
                    Ref / Doc &amp; Time {leftSortOrder === "asc" ? "↑" : "↓"}
                  </th>
                  <th style={{ padding: "6px 8px", textAlign: "left" }}>Party / Division</th>
                  <th style={{ padding: "6px 8px", textAlign: "center" }}>Type</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount (₹)</th>
                </tr>
              </thead>
              <tbody>
                {sortedLeftItems.length > 0 ? (
                  sortedLeftItems.map((item) => {
                    const isOpening = item.id === "opening-cash";
                    return (
                      <tr
                        key={item.id}
                        style={{
                          borderBottom: "1px solid #f1f5f9",
                          background: isOpening ? "#ecfdf5" : "#ffffff",
                        }}
                      >
                        <td style={{ padding: "6px 8px" }}>
                          <DocRefCell docId={item.docId} no={item.no} time={item.time} onSelect={onSelect} />
                        </td>
                        <td style={{ padding: "6px 8px" }}>
                          <div style={{ fontWeight: isOpening ? 800 : 600, color: isOpening ? "#065f46" : "#1e293b" }}>
                            {item.party}
                          </div>
                          {item.note && <div style={{ fontSize: 10.5, color: "#64748b" }}>{item.note}</div>}
                        </td>
                        <td style={{ padding: "6px 8px", textAlign: "center" }}>
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              padding: "2px 6px",
                              borderRadius: 4,
                              background: isOpening ? "#d1fae5" : "#f1f5f9",
                              color: isOpening ? "#065f46" : "#334155",
                            }}
                          >
                            {item.label}
                          </span>
                        </td>
                        <td
                          style={{
                            padding: "6px 8px",
                            textAlign: "right",
                            fontWeight: isOpening ? 800 : 700,
                            color: isOpening ? "#065f46" : "#166534",
                          }}
                        >
                          {rupees(item.amount)}
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan={4} style={{ padding: 14, textAlign: "center", color: "#94a3b8" }}>
                      No opening balance, bills, or receipts on this date.
                    </td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                <tr style={{ background: "#f0fdf4", borderTop: "2px solid #86efac", fontWeight: 800 }}>
                  <td colSpan={3} style={{ padding: "8px 10px", color: "#166534" }}>
                    TOTAL LEFT SIDE ({leftItems.length} entries)
                  </td>
                  <td style={{ padding: "8px 10px", textAlign: "right", color: "#14532d", fontSize: 13.5 }}>
                    {rupees(leftTotal.toFixed(2))}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>

        {/* RIGHT SIDE: ONLINE + DUES + RETURNS + EXPENSES + STAFF + BANK DEPOSITS */}
        <div
          style={{
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: 12,
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div
            style={{
              background: "#fef2f2",
              padding: "11px 16px",
              borderBottom: "1px solid #fecaca",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: 14, color: "#991b1b" }}>
                RIGHT SIDE — ONLINE, DUES, EXPENSES &amp; BANK
              </h3>
              <small style={{ fontSize: 11, color: "#b91c1c" }}>
                UPI transfers, unpaid bill dues, returns, expenses, staff payouts &amp; bank deposits
              </small>
            </div>
            <div style={{ textAlign: "right", fontSize: 15, fontWeight: 800, color: "#b91c1c" }}>
              {rupees(rightTotal.toFixed(2))}
            </div>
          </div>

          <div
            className="no-print"
            style={{
              padding: "6px 12px",
              background: "#fafaf9",
              borderBottom: "1px solid #e7e5e4",
              display: "flex",
              gap: 6,
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <span style={{ fontSize: 11, color: "#64748b", fontWeight: 600 }}>Filter:</span>
            {(
              [
                ["all", `All (${rightItems.length})`],
                ["online", "Online / UPI"],
                ["due", "Dues & Returns"],
                ["cash_out", "Expenses & Bank"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setRightFilter(key)}
                style={{
                  padding: "2px 8px",
                  borderRadius: 6,
                  border: `1px solid ${rightFilter === key ? "#0f766e" : "#cbd5e1"}`,
                  background: rightFilter === key ? "#0f766e" : "#ffffff",
                  color: rightFilter === key ? "#ffffff" : "#475569",
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setRightSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
              title="Click to toggle sorting based on time"
              style={{
                marginLeft: "auto",
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                borderRadius: 6,
                color: "#334155",
                fontSize: 11,
                padding: "2px 8px",
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              Time: {rightSortOrder === "asc" ? "Morning first (AM → PM) ↑" : "Latest first (PM → AM) ↓"}
            </button>
          </div>

          <div className="rojmel-scroll-box" style={{ flex: 1 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#64748b" }}>
                  <th
                    style={{ padding: "6px 8px", textAlign: "left", cursor: "pointer", userSelect: "none" }}
                    onClick={() => setRightSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
                    title="Click to sort based on time"
                  >
                    Ref / Doc &amp; Time {rightSortOrder === "asc" ? "↑" : "↓"}
                  </th>
                  <th style={{ padding: "6px 8px", textAlign: "left" }}>Particulars</th>
                  <th style={{ padding: "6px 8px", textAlign: "center" }}>Category</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount (₹)</th>
                </tr>
              </thead>
              <tbody>
                {sortedRightItems.length > 0 ? (
                  <>
                    {sortedRightItems.map((item) => {
                      const badge = RIGHT_BADGE_STYLES[item.category] ?? RIGHT_BADGE_STYLES.other;
                      const visible = matchesRightFilter(item);
                      return (
                        <tr
                          key={item.id}
                          className={visible ? undefined : "rojmel-screen-hidden"}
                          style={{ borderBottom: "1px solid #f1f5f9" }}
                        >
                          <td style={{ padding: "6px 8px" }}>
                            <DocRefCell docId={item.docId} no={item.no} time={item.time} onSelect={onSelect} />
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <div style={{ fontWeight: 600, color: "#1e293b" }}>{item.party}</div>
                            {item.note && <div style={{ fontSize: 10.5, color: "#64748b" }}>{item.note}</div>}
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "center" }}>
                            <span
                              style={{
                                fontSize: 10,
                                fontWeight: 700,
                                padding: "2px 6px",
                                borderRadius: 4,
                                background: badge.bg,
                                color: badge.fg,
                              }}
                            >
                              {badge.text}
                            </span>
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, color: "#b91c1c" }}>
                            {rupees(item.amount)}
                          </td>
                        </tr>
                      );
                    })}
                    {visibleRightCount === 0 && (
                      <tr className="no-print">
                        <td colSpan={4} style={{ padding: 14, textAlign: "center", color: "#94a3b8" }}>
                          No items matching this filter on this date.
                        </td>
                      </tr>
                    )}
                  </>
                ) : (
                  <tr>
                    <td colSpan={4} style={{ padding: 14, textAlign: "center", color: "#94a3b8" }}>
                      No online, due, expense, or bank deductions on this date.
                    </td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                <tr style={{ background: "#fef2f2", borderTop: "2px solid #fca5a5", fontWeight: 800 }}>
                  <td colSpan={3} style={{ padding: "8px 10px", color: "#991b1b" }}>
                    TOTAL RIGHT SIDE ({rightItems.length} entries)
                  </td>
                  <td style={{ padding: "8px 10px", textAlign: "right", color: "#7f1d1d", fontSize: 13.5 }}>
                    {rupees(rightTotal.toFixed(2))}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      </div>

      {/* NOTEBOOK CASH CALCULATION & DENOMINATION BLOCK */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(360px, 1fr))",
          gap: 16,
          marginBottom: 22,
          alignItems: "start",
        }}
      >
        {/* Left − Right Cash Summary Box */}
        <div style={{ background: "#ffffff", border: "2px solid #0d9488", borderRadius: 12, padding: "14px 18px" }}>
          <h3 style={{ margin: "0 0 10px", fontSize: 14, color: "#0f766e" }}>
            CLOSING CASH SUMMARY (LEFT − RIGHT)
          </h3>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <tbody>
              <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                <td style={{ padding: "6px 0", color: "#334155" }}>Total Left Side (Opening + Load/Bills + Collections)</td>
                <td style={{ padding: "6px 0", textAlign: "right", fontWeight: 700, color: "#15803d" }}>
                  {rupees(leftTotal.toFixed(2))}
                </td>
              </tr>
              <tr style={{ borderBottom: "1px solid #e2e8f0" }}>
                <td style={{ padding: "6px 0", color: "#334155" }}>(−) Total Right Side (Online + Dues + Expenses + Bank)</td>
                <td style={{ padding: "6px 0", textAlign: "right", fontWeight: 700, color: "#b91c1c" }}>
                  −{rupees(rightTotal.toFixed(2))}
                </td>
              </tr>
              <tr style={{ background: "#f0fdfa" }}>
                <td style={{ padding: "8px 6px", fontWeight: 800, color: "#0f766e" }}>
                  (=) Expected Closing Cash in Drawer
                </td>
                <td style={{ padding: "8px 6px", textAlign: "right", fontWeight: 900, fontSize: 16, color: "#0f766e" }}>
                  {rupees(expectedCash.toFixed(2))}
                </td>
              </tr>
              {activeCountedStr !== null && (
                <>
                  <tr style={{ borderTop: "1px solid #e2e8f0" }}>
                    <td style={{ padding: "7px 6px", fontWeight: 700, color: "#1e293b" }}>
                      Physical Note Count {liveDenomTotal ? "(Live)" : "(Closed Record)"}
                    </td>
                    <td style={{ padding: "7px 6px", textAlign: "right", fontWeight: 800, color: "#0f172a" }}>
                      {rupees(activeCountedStr)}
                    </td>
                  </tr>
                  {activeDiff !== null && (
                    <tr style={{ background: activeDiff.isZero() ? "#f0fdf4" : "#fffbeb" }}>
                      <td style={{ padding: "7px 6px", fontWeight: 800, color: activeDiff.isZero() ? "#166534" : "#b91c1c" }}>
                        Difference (Counted − Expected)
                      </td>
                      <td style={{ padding: "7px 6px", textAlign: "right", fontWeight: 900, color: activeDiff.isZero() ? "#15803d" : "#b91c1c" }}>
                        {activeDiff.isZero()
                          ? "₹0.00 (Exact Match)"
                          : `${activeDiff.gt(0) ? "+" : ""}${rupees(activeDiff.toFixed(2))} (${activeDiff.gt(0) ? "Surplus" : "Shortage"})`}
                      </td>
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>

        {/* Denomination Counter (₹500–₹10 + Coins) */}
        <NoteDenominationCounter
          value={denomCounts}
          onChange={onDenomChange}
          expected={expectedCash.toFixed(2)}
          onApplyTotal={!d.is_closed ? onApplyDenomToClose : undefined}
        />
      </div>

      {/* SUPPORTING BREAKDOWN: SALESMAN RUNNING DUES + BANK BOOK + UNSETTLED WATCHLIST */}
      <div style={{ marginBottom: 10, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>
          Supporting Schedules — Salesman Running Dues &amp; Bank / Unsettled Status
        </span>
        <button
          type="button"
          className="no-print"
          onClick={() => setShowDuesAndBankDetails((p) => !p)}
          style={{ background: "none", border: "none", color: "#0f766e", fontSize: 12, fontWeight: 700, cursor: "pointer" }}
        >
          {showDuesAndBankDetails ? "Collapse supporting tables" : "Show supporting tables"}
        </button>
      </div>

      {showDuesAndBankDetails && (
        <>
          {/* Salesman Running Dues Table */}
          <div style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 12, overflow: "hidden", marginBottom: 18 }}>
            <div style={{ background: "#f8fafc", padding: "10px 16px", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: 8 }}>
              <Users size={15} style={{ color: "#0f766e" }} />
              <strong style={{ fontSize: 13, color: "#0f172a" }}>
                SALESMAN RUNNING DUES &amp; SETTLEMENT ({dateLabel(selectedDate)})
              </strong>
            </div>
            <div className="rojmel-scroll-box" style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1", color: "#475569" }}>
                    <th style={{ padding: "7px 10px", textAlign: "left" }}>Salesman</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Opening Due</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Billed (+)</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Returns (−)</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Cash Paid (−)</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Verified UPI (−)</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Adj / Refunds (±)</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Closing Due</th>
                    <th style={{ padding: "7px 10px", textAlign: "right" }}>Pending UPI</th>
                  </tr>
                </thead>
                <tbody>
                  {salesmenRows.length > 0 ? (
                    salesmenRows.map((s) => {
                      const adj = D(str(s.other_adjustments ?? "0.00"));
                      const pending = D(str(s.pending_online ?? "0.00"));
                      return (
                        <tr key={s.salesman_id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "6px 10px", fontWeight: 700, color: "#0f172a" }}>
                            {s.salesman_name} <span style={{ fontSize: 10.5, color: "#94a3b8", fontWeight: 400 }}>({s.salesman_code})</span>
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", color: "#64748b" }}>{rupees(s.opening_due)}</td>
                          <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 600 }}>
                            {s.billed_today !== "0.00" ? `+${rupees(s.billed_today)}` : "—"}
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", color: "#b91c1c" }}>
                            {s.returned_today !== "0.00" ? `-${rupees(s.returned_today)}` : "—"}
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 600, color: "#166534" }}>
                            {s.cash_collected !== "0.00" ? `-${rupees(s.cash_collected)}` : "—"}
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 600, color: "#2563eb" }}>
                            {s.online_collected !== "0.00" ? `-${rupees(s.online_collected)}` : "—"}
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", color: adj.isZero() ? "#94a3b8" : "#7c2d12" }}>
                            {adj.isZero() ? "—" : (adj.gt(0) ? `+${rupees(adj.toFixed(2))}` : rupees(adj.toFixed(2)))}
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 800, color: "#0f172a" }}>
                            {rupees(s.closing_due)}
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", color: pending.gt(0) ? "#b45309" : "#94a3b8", fontWeight: pending.gt(0) ? 700 : 400 }}>
                            {pending.gt(0) ? rupees(pending.toFixed(2)) : "—"}
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan={9} style={{ padding: 14, textAlign: "center", color: "#94a3b8" }}>
                        No salesman balances or activity on this date.
                      </td>
                    </tr>
                  )}
                </tbody>
                {salesmenRows.length > 0 && (
                  <tfoot>
                    <tr style={{ background: "#f0fdfa", borderTop: "2px solid #99f6e4", fontWeight: 800 }}>
                      <td style={{ padding: "7px 10px", color: "#0f766e" }}>TOTAL</td>
                      <td style={{ padding: "7px 10px", textAlign: "right" }}>{rupees(salesmanTotals.opening)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "right" }}>+{rupees(salesmanTotals.billed)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "right", color: "#b91c1c" }}>-{rupees(salesmanTotals.returned)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "right", color: "#166534" }}>-{rupees(salesmanTotals.cash)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "right", color: "#2563eb" }}>-{rupees(salesmanTotals.online)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "right" }}>{rupees(salesmanTotals.adj)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "right", color: "#0f766e" }}>{rupees(salesmanTotals.closing)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "right", color: "#b45309" }}>{rupees(salesmanTotals.pendingOnline)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>

          {/* Bank Accounts & Unsettled Watchlist */}
          <div style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 12, overflow: "hidden", marginBottom: 16 }}>
            <div style={{ background: "#eff6ff", padding: "10px 16px", borderBottom: "1px solid #bfdbfe", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Landmark size={15} style={{ color: "#1d4ed8" }} />
                <strong style={{ fontSize: 13, color: "#1e3a8a" }}>
                  BANK ACCOUNTS &amp; UNSETTLED ITEMS
                </strong>
              </div>
              <div style={{ fontSize: 12 }}>
                Confirmed UPI In: <strong style={{ color: "#1d4ed8" }}>{rupees(d?.collections_summary?.total_online ?? "0.00")}</strong>
                {" · "}
                Bank Outflows: <strong style={{ color: "#b91c1c" }}>{rupees(d?.outflows_summary?.total_bank_outflows ?? "0.00")}</strong>
              </div>
            </div>

            {bankAccounts.length > 0 && (
              <div className="rojmel-scroll-box" style={{ overflowX: "auto", borderBottom: "1px solid #e2e8f0" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                      <th style={{ padding: "6px 12px", textAlign: "left" }}>Bank Account</th>
                      <th style={{ padding: "6px 12px", textAlign: "right" }}>Opening</th>
                      <th style={{ padding: "6px 12px", textAlign: "right" }}>Bank In (+)</th>
                      <th style={{ padding: "6px 12px", textAlign: "right" }}>Bank Out (−)</th>
                      <th style={{ padding: "6px 12px", textAlign: "right" }}>Closing Book Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bankAccounts.map((b) => (
                      <tr key={b.account_id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "6px 12px", fontWeight: 600 }}>
                          {b.account_name} <span style={{ fontSize: 11, color: "#64748b", fontWeight: 400 }}>({b.holder})</span>
                        </td>
                        <td style={{ padding: "6px 12px", textAlign: "right", color: "#64748b" }}>{rupees(b.opening)}</td>
                        <td style={{ padding: "6px 12px", textAlign: "right", color: "#1d4ed8", fontWeight: 600 }}>+{rupees(b.inflows)}</td>
                        <td style={{ padding: "6px 12px", textAlign: "right", color: "#b91c1c" }}>-{rupees(b.outflows)}</td>
                        <td style={{ padding: "6px 12px", textAlign: "right", fontWeight: 800 }}>{rupees(b.closing)}</td>
                      </tr>
                    ))}
                  </tbody>
                  {d?.bank_summary && (
                    <tfoot>
                      <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1", fontWeight: 800 }}>
                        <td style={{ padding: "6px 12px" }}>TOTAL BANK</td>
                        <td style={{ padding: "6px 12px", textAlign: "right" }}>{rupees(d.bank_summary.opening)}</td>
                        <td style={{ padding: "6px 12px", textAlign: "right", color: "#1d4ed8" }}>+{rupees(d.bank_summary.inflows)}</td>
                        <td style={{ padding: "6px 12px", textAlign: "right", color: "#b91c1c" }}>-{rupees(d.bank_summary.outflows)}</td>
                        <td style={{ padding: "6px 12px", textAlign: "right", color: "#1e3a8a" }}>{rupees(d.bank_summary.closing)}</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            )}

            {(bankOtherInflows.length > 0 || bankOutflows.length > 0) && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", borderBottom: "1px solid #e2e8f0" }}>
                <div style={{ padding: "8px 14px", borderRight: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#0f766e", marginBottom: 4 }}>
                    OTHER BANK CREDITS (Deposits Credited / Transfers / Unidentified)
                  </div>
                  {bankOtherInflows.length > 0 ? (
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
                      <tbody>
                        {bankOtherInflows.map((bi) => (
                          <tr key={`${bi.id}-${bi.account_name}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "4px 6px" }}>
                              <DocRefCell docId={bi.id} no={bi.no} time={bi.time} onSelect={onSelect} />
                            </td>
                            <td style={{ padding: "4px 6px" }}>
                              <b>{bi.party}</b> <span style={{ color: "#64748b" }}>→ {bi.account_name}</span>
                            </td>
                            <td style={{ padding: "4px 6px", textAlign: "right", fontWeight: 700, color: "#0f766e" }}>
                              {rupees(bi.amount)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>None on this date.</div>
                  )}
                </div>
                <div style={{ padding: "8px 14px" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#991b1b", marginBottom: 4 }}>
                    BANK OUTFLOWS (Bank Expenses / Staff / Reversals)
                  </div>
                  {bankOutflows.length > 0 ? (
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
                      <tbody>
                        {bankOutflows.map((bm) => (
                          <tr key={bm.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "4px 6px" }}>
                              <DocRefCell docId={bm.id} no={bm.no} time={bm.time} onSelect={onSelect} />
                            </td>
                            <td style={{ padding: "4px 6px" }}>
                              <b>{bm.party}</b>
                              {bm.note && <div style={{ fontSize: 10, color: "#64748b" }}>{bm.note}</div>}
                            </td>
                            <td style={{ padding: "4px 6px", textAlign: "right", fontWeight: 700, color: "#b91c1c" }}>
                              {rupees(bm.amount)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>None on this date.</div>
                  )}
                </div>
              </div>
            )}

            <div style={{ padding: "10px 16px", background: "#fffbeb" }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 18, alignItems: "center", fontSize: 12 }}>
                <span style={{ display: "flex", alignItems: "center", gap: 6, color: "#92400e", fontWeight: 700 }}>
                  <Clock size={14} /> Unsettled as of {dateLabel(selectedDate)}:
                </span>
                <span>
                  Pending Online Claims:{" "}
                  <strong style={{ color: pendingClaims.length > 0 ? "#b45309" : "#475569" }}>
                    {rupees(d?.unsettled_summary?.pending_claims_total ?? "0.00")} ({pendingClaims.length})
                  </strong>
                </span>
                <span>
                  Deposits in Transit:{" "}
                  <strong style={{ color: D(depositsInTransit).gt(0) ? "#c2410c" : "#475569" }}>
                    {rupees(depositsInTransit)}
                  </strong>
                </span>
                {pendingRouteBalances.map((rb) => (
                  <span key={rb.account_id}>
                    Route Holding ({rb.account_name}):{" "}
                    <strong style={{ color: "#b45309" }}>{rupees(rb.balance)}</strong>
                  </span>
                ))}
              </div>

              {pendingClaims.length > 0 && (
                <div className="rojmel-scroll-box" style={{ overflowX: "auto", marginTop: 8 }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5, background: "#ffffff", border: "1px solid #fde68a" }}>
                    <thead>
                      <tr style={{ background: "#fef3c7", color: "#92400e", borderBottom: "1px solid #fde68a" }}>
                        <th style={{ padding: "5px 8px", textAlign: "left" }}>Claimed Date</th>
                        <th style={{ padding: "5px 8px", textAlign: "left" }}>Party (Division)</th>
                        <th style={{ padding: "5px 8px", textAlign: "left" }}>Receiving Bank</th>
                        <th style={{ padding: "5px 8px", textAlign: "left" }}>Reference / UTR</th>
                        <th style={{ padding: "5px 8px", textAlign: "right" }}>Pending Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingClaims.map((pc) => (
                        <tr key={pc.id} style={{ borderBottom: "1px solid #fef3c7" }}>
                          <td style={{ padding: "5px 8px", color: "#64748b" }}>{dateLabel(pc.actual_date)}</td>
                          <td style={{ padding: "5px 8px", fontWeight: 600 }}>
                            {pc.party} <span style={{ color: "#64748b", fontWeight: 400 }}>({pc.division})</span>
                          </td>
                          <td style={{ padding: "5px 8px" }}>{pc.account_name}</td>
                          <td style={{ padding: "5px 8px", color: "#475569" }}>{pc.reference || "—"}</td>
                          <td style={{ padding: "5px 8px", textAlign: "right", fontWeight: 700, color: "#b45309" }}>
                            {rupees(pc.amount)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* Print Signature Footer */}
      <div
        className="print-only"
        style={{
          marginTop: 20,
          paddingTop: 12,
          borderTop: "1px dashed #94a3b8",
          display: "flex",
          justifyContent: "space-between",
          fontSize: 11,
        }}
      >
        <div>Prepared &amp; Counted By (Manager): __________________________</div>
        <div>Verified &amp; Approved By (Owner): __________________________</div>
      </div>
    </div>
  );
}
