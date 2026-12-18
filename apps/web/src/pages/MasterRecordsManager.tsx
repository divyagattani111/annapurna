import {
  useEffect,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  Download,
  Pencil,
  Plus,
  Star,
  X,
  Trash2,
} from "lucide-react";
import {
  rowsSchema, rowSchema, cleanDecimal,
  type CommandName,
} from "@ledger/contracts";
import { api } from "../api";
import { AmountInput, Button, DateInput, Field } from "../components/ui";
import { D, str, arr,
  dateLabel, type Row,
} from "../utils/helpers";


export function MasterRecordsManager({
  masters,
  date,
  owner,
  setAction,
}: {
  masters: Row;
  date: string;
  owner?: boolean;
  setAction: (n: CommandName) => void;
}) {
  const [activeTab, setActiveTab] = useState<"products" | "confectionery" | "salesmen" | "employees" | "foods_salesmen">("products");
  const [searchQuery, setSearchQuery] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingItem, setEditingItem] = useState<{ type: string; id: string } | null>(null);
  const [status, setStatus] = useState("");
  const [statusIsError, setStatusIsError] = useState(false);

  const showSuccess = (msg: string) => {
    setStatusIsError(false);
    setStatus(msg);
  };
  const showError = (err: unknown) => {
    setStatusIsError(true);
    setStatus(err instanceof Error ? err.message : String(err));
  };

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(""), 10000);
    return () => clearTimeout(timer);
  }, [status]);
  const qc = useQueryClient();

  // Load and manage employees from API
  const employeesQuery = useQuery({
    queryKey: ["employees"],
    queryFn: async () => {
      const r = await fetch("/api/v1/employees");
      if (!r.ok) throw new Error(`Failed to load employees (${r.status})`);
      return (await r.json()) as Array<{ id: string; name: string; role: string; phone?: string; active: boolean }>;
    },
  });
  const employees = employeesQuery.data ?? [];

  // Load and manage foods salesmen from API
  const foodsSalesmenQuery = useQuery({
    queryKey: ["foods-salesmen"],
    queryFn: async () => {
      const r = await fetch("/api/v1/foods-salesmen");
      if (!r.ok) throw new Error(`Failed to load foods salesmen (${r.status})`);
      return (await r.json()) as Array<{ id: string; name: string; territory?: string; phone?: string; active: boolean }>;
    },
  });
  const foodsSalesmen = foodsSalesmenQuery.data ?? [];

  // Load and manage ITC customers from API
  const customersQuery = useQuery({
    queryKey: ["itc-customers"],
    queryFn: async () => {
      const r = await fetch("/api/v1/itc/customers");
      if (!r.ok) throw new Error(`Failed to load customers (${r.status})`);
      return (await r.json()) as Array<{
        id: string;
        customer_id: string;
        customer_name: string;
        salesman_itc_id: string;
        salesman_name: string;
        beat_code: string;
        beat_name: string;
        salesman_id: string | null;
        active: boolean;
        is_gst: boolean;
      }>;
    },
  });
  const customers = customersQuery.data ?? [];

  const [newEmpName, setNewEmpName] = useState("");
  const [newEmpRole, setNewEmpRole] = useState("");
  const [newEmpPhone, setNewEmpPhone] = useState("");

  const [newFoodsName, setNewFoodsName] = useState("");
  const [newFoodsTerritory, setNewFoodsTerritory] = useState("");
  const [newFoodsPhone, setNewFoodsPhone] = useState("");

  const products = arr(masters.products);
  const cigaretteProducts = products.filter((p) => p.category === "CG-01 CIGARETTE" || p.category === "cigarette" || !p.category);
  const confectioneryProducts = products.filter((p) => p.category === "CF-05 CONFECTIONERY" || p.category === "confectionery");
  const salesmen = arr(masters.salesmen);
  const accounts = arr(masters.accounts);

  const [productFilter, setProductFilter] = useState<"all" | "focus" | "standard">("all");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupNicknameDraft, setGroupNicknameDraft] = useState("");
  const [savingGroup, setSavingGroup] = useState(false);

  const saveGroupNickname = async (rootProductId: string) => {
    setSavingGroup(true);
    try {
      await api(
        `products/${rootProductId}/group-nickname`,
        rowSchema,
        { groupNickname: groupNicknameDraft.trim() || null },
        "PATCH",
      );
      setEditingGroupId(null);
      await qc.invalidateQueries();
      showSuccess("Group nickname updated.");
    } catch (e) {
      showError(e);
    } finally {
      setSavingGroup(false);
    }
  };

  const toggleFocus = async (productId: string, currentIsFocus: boolean) => {
    setStatus("");
    try {
      await api(
        "products/" + productId + "/focus",
        rowSchema,
        { isFocusBrand: !currentIsFocus },
        "PATCH"
      );
      showSuccess(
        currentIsFocus
          ? "Removed from Focus Brands."
          : "Marked as Focus Brand (prioritized to CDM first)."
      );
      await qc.invalidateQueries();
    } catch (e) {
      showError(e);
    }
  };

  const toggleStatus = async (type: string, id: string, currentActive: boolean) => {
    setStatus("");
    try {
      if (type === "employees") {
        await api("employees/" + id, z.any(), { active: !currentActive }, "PATCH");
        await qc.invalidateQueries({ queryKey: ["employees"] });
        showSuccess("Employee status updated.");
        return;
      }
      if (type === "foods_salesmen") {
        await api("foods-salesmen/" + id, z.any(), { active: !currentActive }, "PATCH");
        await qc.invalidateQueries({ queryKey: ["foods-salesmen"] });
        showSuccess("Foods salesman status updated.");
        return;
      }
      if (type === "customers") {
        const res = await fetch(`/api/v1/itc/customers/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ active: !currentActive }),
        });
        if (!res.ok) throw new Error(`Failed to update customer status (${res.status})`);
        await qc.invalidateQueries({ queryKey: ["itc-customers"] });
        await qc.invalidateQueries({ queryKey: ["salesman-customers"] });
        await qc.invalidateQueries({ queryKey: ["direct-cig-summary"] });
        showSuccess("Customer status updated.");
        return;
      }
      await api("masters/" + type + "/" + id, rowSchema, { active: !currentActive }, "PATCH");
      showSuccess("Status updated; historical records preserved.");
      await qc.invalidateQueries();
    } catch (e) {
      showError(e);
    }
  };

  return (
    <section className="panel" style={{ padding: "20px 24px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12, marginBottom: 16 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: "1.35rem", fontWeight: 700 }}>Configure master records</h2>
          <p className="muted small" style={{ margin: "4px 0 0" }}>
            Add, edit, set credit policies/effective rates, and activate or deactivate master items without losing historical records.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <Button
            className="secondary"
            onClick={() => {
              const exportData = {
                exportedAt: new Date().toISOString(),
                recordCounts: {
                  products: products.length,
                  salesmen: salesmen.length,
                  accounts: accounts.length,
                  employees: employees.length,
                  foodsSalesmen: foodsSalesmen.length,
                  customers: customers.length,
                },
                salesmen,
                products,
                moneyAccounts: accounts,
                employees,
                foodsSalesmen,
                customers,
              };
              const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              const istToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
              a.download = `master_records_${istToday}.json`;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
            }}
            style={{ fontSize: "0.85rem", padding: "6px 14px", display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <Download size={15} /> Backup Masters JSON
          </Button>
          {owner && (
            <>
              <Button className="secondary" onClick={() => setAction("opening")}>
                Approve opening entry
              </Button>
              <Button className="secondary" onClick={() => setAction("adjustment")}>
                Correcting adjustment
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Sub Tabs: Products, Confectionery, Salesmen, Staff, Foods Salesmen */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid #e7e5e4", marginBottom: 18, flexWrap: "wrap", gap: 8 }}>
        <div
          style={{
            display: "flex",
            gap: 20,
            overflowX: "auto",
            WebkitOverflowScrolling: "touch",
            maxWidth: "100%",
            scrollbarWidth: "none",
          }}
        >
          {(
            [
              ["products", "Cigarette Products", cigaretteProducts.length],
              ["confectionery", "Confectionery Master", confectioneryProducts.length],
              ["salesmen", "Salesmen", salesmen.length],
              ["employees", "Staff", employees.length],
              ["foods_salesmen", "Foods Salesmen", foodsSalesmen.length],
            ] as const
          ).map(([k, label, count]) => {
            const active = activeTab === k;
            return (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setActiveTab(k);
                  setSearchQuery("");
                  setShowAddForm(false);
                  setEditingItem(null);
                  setStatus("");
                  setStatusIsError(false);
                  setNewEmpName("");
                  setNewEmpRole("");
                  setNewEmpPhone("");
                  setNewFoodsName("");
                  setNewFoodsTerritory("");
                  setNewFoodsPhone("");
                }}
                style={{
                  background: "none",
                  border: "none",
                  borderBottom: active ? "2.5px solid #c2410c" : "2.5px solid transparent",
                  padding: "10px 4px",
                  fontWeight: active ? 700 : 500,
                  flexShrink: 0,
                  whiteSpace: "nowrap",
                  fontSize: "0.92rem",
                  color: active ? "#9a3412" : "#78716c",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <span>{label}</span>
                <span
                  style={{
                    background: active ? "#ffedd5" : "#f5f5f4",
                    color: active ? "#9a3412" : "#a8a29e",
                    fontSize: "0.75rem",
                    padding: "1px 7px",
                    borderRadius: 12,
                    fontWeight: 600,
                  }}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        <Button
          className="primary"
          onClick={() => {
            setShowAddForm((prev) => !prev);
            setEditingItem(null);
          }}
          style={{ fontSize: "0.85rem", padding: "6px 14px", display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <Plus size={15} />
          {showAddForm
            ? "Cancel Add"
            : `Add new ${activeTab === "products" ? "cigarette product" : activeTab === "confectionery" ? "confectionery item" : activeTab === "salesmen" ? "salesman" : activeTab === "foods_salesmen" ? "foods salesman" : "employee"}`}
        </Button>
      </div>

      {status && (
        <p className={statusIsError ? "notice error" : "notice success"} role="status" style={{ marginBottom: 16 }}>
          {status}
        </p>
      )}

      {/* Inline Add Drawer */}
      {showAddForm && (
        <div style={{ background: "#fcfbf7", padding: "16px 20px", borderRadius: 12, border: "1px solid #e7e5e4", marginBottom: 20 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <strong style={{ fontSize: "0.95rem" }}>
              Add new {activeTab === "products" ? "cigarette product" : activeTab === "confectionery" ? "confectionery item" : activeTab === "salesmen" ? "salesman" : activeTab === "foods_salesmen" ? "foods salesman" : "staff employee"}
            </strong>
          </div>
          {activeTab === "confectionery" ? (
            <ProductRateEditor
              date={date}
              defaultCategory="CF-05 CONFECTIONERY"
              existingProducts={products}
              onDone={() => {
                setShowAddForm(false);
                showSuccess("New confectionery item saved to database.");
              }}
              onCancel={() => setShowAddForm(false)}
            />
          ) : activeTab === "employees" ? (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!newEmpName.trim()) return;
                try {
                  await api(
                    "employees",
                    z.any(),
                    {
                      name: newEmpName.trim(),
                      role: newEmpRole.trim() || "Staff / Helper",
                      phone: newEmpPhone.trim() || undefined,
                    },
                    "POST"
                  );
                  await qc.invalidateQueries({ queryKey: ["employees"] });
                  setNewEmpName("");
                  setNewEmpRole("");
                  setNewEmpPhone("");
                  setShowAddForm(false);
                  showSuccess("New employee saved to database.");
                } catch (err) {
                  showError(err);
                }
              }}
            >
              <div className="form-grid">
                <Field label="Employee Full Name *">
                  <input
                    value={newEmpName}
                    onChange={(e) => setNewEmpName(e.target.value)}
                    placeholder="e.g. Ramesh Kumar"
                    required
                  />
                </Field>
                <Field label="Designation / Role">
                  <input
                    value={newEmpRole}
                    onChange={(e) => setNewEmpRole(e.target.value)}
                    placeholder="e.g. Driver, Helper, Godown Worker"
                  />
                </Field>
                <Field label="Contact Phone">
                  <input
                    value={newEmpPhone}
                    onChange={(e) => setNewEmpPhone(e.target.value)}
                    placeholder="e.g. 9876543210"
                  />
                </Field>
              </div>
              <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
                <Button type="submit" className="primary" style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
                  Save Employee
                </Button>
                <Button className="secondary" onClick={() => setShowAddForm(false)} style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : activeTab === "foods_salesmen" ? (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!newFoodsName.trim()) return;
                try {
                  await api(
                    "foods-salesmen",
                    z.any(),
                    {
                      name: newFoodsName.trim(),
                      territory: newFoodsTerritory.trim() || undefined,
                      phone: newFoodsPhone.trim() || undefined,
                    },
                    "POST"
                  );
                  await qc.invalidateQueries({ queryKey: ["foods-salesmen"] });
                  setNewFoodsName("");
                  setNewFoodsTerritory("");
                  setNewFoodsPhone("");
                  setShowAddForm(false);
                  showSuccess("New foods salesman saved to database.");
                } catch (err) {
                  showError(err);
                }
              }}
            >
              <div className="form-grid">
                <Field label="Foods Salesman Name *">
                  <input
                    value={newFoodsName}
                    onChange={(e) => setNewFoodsName(e.target.value)}
                    placeholder="e.g. Sunil Agrawal (Foods)"
                    required
                  />
                </Field>
                <Field label="Territory / Route">
                  <input
                    value={newFoodsTerritory}
                    onChange={(e) => setNewFoodsTerritory(e.target.value)}
                    placeholder="e.g. Main Market, Route 1"
                  />
                </Field>
                <Field label="Contact Phone">
                  <input
                    value={newFoodsPhone}
                    onChange={(e) => setNewFoodsPhone(e.target.value)}
                    placeholder="e.g. 9823011221"
                  />
                </Field>
              </div>
              <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
                <Button type="submit" className="primary" style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
                  Save Foods Salesman
                </Button>
                <Button className="secondary" onClick={() => setShowAddForm(false)} style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : activeTab === "products" ? (
            <ProductRateEditor
              date={date}
              defaultCategory="CG-01 CIGARETTE"
              existingProducts={products}
              onDone={() => {
                setShowAddForm(false);
                showSuccess("New cigarette product saved to database.");
              }}
              onCancel={() => setShowAddForm(false)}
            />
          ) : (
            <MasterForm
              kind={activeTab}
              date={date}
              owner={owner}
              onDone={() => {
                setShowAddForm(false);
              }}
            />
          )}
        </div>
      )}

      {/* Tab 1: Products */}
      <div style={{ marginBottom: 12, display: "flex", alignItems: "center", gap: 8 }}>
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={`Search ${activeTab === "products" ? "cigarette products (name, code, brand, category)" : activeTab === "confectionery" ? "confectionery (name, code, brand, category)" : activeTab === "salesmen" ? "salesmen (name, ITC ID, beat, phone)" : activeTab === "foods_salesmen" ? "foods salesmen (name, territory, phone)" : "staff (name, role, phone)"}...`}
          style={{
            flex: 1,
            maxWidth: 420,
            padding: "6px 10px",
            borderRadius: 6,
            border: "1px solid #cbd5e1",
            fontSize: "0.85rem",
            background: "#fff",
          }}
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => setSearchQuery("")}
            style={{
              padding: "5px 10px",
              borderRadius: 6,
              border: "1px solid #cbd5e1",
              background: "#f8fafc",
              fontSize: "0.8rem",
              cursor: "pointer",
              color: "#475569",
            }}
          >
            Clear
          </button>
        )}
      </div>

      {activeTab === "products" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {(() => {
            const focusCount = cigaretteProducts.filter((p) => p.is_focus_brand === true).length;
            const displayProducts = productFilter === "focus"
              ? cigaretteProducts.filter((p) => p.is_focus_brand === true)
              : productFilter === "standard"
                ? cigaretteProducts.filter((p) => !p.is_focus_brand)
                : cigaretteProducts;

            return (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6, flexWrap: "wrap", gap: 8 }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <span style={{ fontSize: "0.85rem", color: "#64748b", fontWeight: 600 }}>Filter:</span>
                    <button
                      type="button"
                      onClick={() => setProductFilter("all")}
                      style={{
                        background: productFilter === "all" ? "#f1f5f9" : "none",
                        border: "1px solid",
                        borderColor: productFilter === "all" ? "#cbd5e1" : "transparent",
                        padding: "3px 10px",
                        borderRadius: 6,
                        fontSize: "0.82rem",
                        fontWeight: productFilter === "all" ? 700 : 500,
                        cursor: "pointer",
                        color: productFilter === "all" ? "#0f172a" : "#64748b",
                      }}
                    >
                      All Cigarettes ({cigaretteProducts.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setProductFilter("focus")}
                      style={{
                        background: productFilter === "focus" ? "#fef3c7" : "none",
                        border: "1px solid",
                        borderColor: productFilter === "focus" ? "#f59e0b" : "transparent",
                        padding: "3px 10px",
                        borderRadius: 6,
                        fontSize: "0.82rem",
                        fontWeight: productFilter === "focus" ? 700 : 500,
                        cursor: "pointer",
                        color: productFilter === "focus" ? "#92400e" : "#64748b",
                      }}
                    >
                      ⭐ Focus Brands ({focusCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => setProductFilter("standard")}
                      style={{
                        background: productFilter === "standard" ? "#f1f5f9" : "none",
                        border: "1px solid",
                        borderColor: productFilter === "standard" ? "#cbd5e1" : "transparent",
                        padding: "3px 10px",
                        borderRadius: 6,
                        fontSize: "0.82rem",
                        fontWeight: productFilter === "standard" ? 700 : 500,
                        cursor: "pointer",
                        color: productFilter === "standard" ? "#0f172a" : "#64748b",
                      }}
                    >
                      Standard Brands ({cigaretteProducts.length - focusCount})
                    </button>
                  </div>
                  <div style={{ fontSize: "0.82rem", color: "#64748b" }}>
                    ⭐ Focus Brands are prioritized to CDM first during ITC export splitting.
                  </div>
                </div>

                {(() => {
                  const q = searchQuery.trim().toLowerCase();
                  // Build connected components across all cigaretteProducts via replaces_product_id
                  const visibleSet = new Set(displayProducts.map((p) => str(p.id)));
                  const visited = new Set<string>();
                  const components: Row[][] = [];

                  for (const seed of displayProducts) {
                    const seedId = str(seed.id);
                    if (visited.has(seedId)) continue;
                    const comp: Row[] = [];
                    const queue: string[] = [seedId];
                    visited.add(seedId);
                    while (queue.length > 0) {
                      const curId = queue.shift()!;
                      const curProd = cigaretteProducts.find((x) => str(x.id) === curId);
                      if (curProd && visibleSet.has(curId)) comp.push(curProd);
                      for (const cand of cigaretteProducts) {
                        const cid = str(cand.id);
                        if (visited.has(cid)) continue;
                        const linked =
                          str(cand.replaces_product_id) === curId ||
                          (curProd ? str(curProd.replaces_product_id) === cid : false);
                        if (linked) {
                          visited.add(cid);
                          queue.push(cid);
                        }
                      }
                    }
                    if (comp.length > 0) {
                      // Sort inside group: root (no replaces_product_id) first, then by code
                      comp.sort((a, b) => {
                        const aRoot = !a.replaces_product_id ? 0 : 1;
                        const bRoot = !b.replaces_product_id ? 0 : 1;
                        if (aRoot !== bRoot) return aRoot - bRoot;
                        return str(a.code).localeCompare(str(b.code));
                      });
                      components.push(comp);
                    }
                  }

                  const filteredGroups = components.filter((group) => {
                    if (!q) return true;
                    return group.some((p) =>
                      [p.name, p.code, p.brand, p.category, p.barcode, p.group_nickname].some((f) =>
                        str(f).toLowerCase().includes(q),
                      ),
                    );
                  });

                  const renderProductCard = (p: Row, inGroup: boolean) => {
                    const isEditing = editingItem?.type === "products" && editingItem?.id === str(p.id);
                    const replacedProd = p.replaces_product_id
                      ? cigaretteProducts.find((x) => str(x.id) === str(p.replaces_product_id))
                      : null;
                    return (
                      <div
                        key={str(p.id)}
                        style={{
                          border: inGroup ? "1px solid #fed7aa" : "1px solid #e7e5e4",
                          borderRadius: inGroup ? 10 : 12,
                          padding: inGroup ? "10px 14px" : "14px 18px",
                          background: p.active ? "#ffffff" : "#fafaf9",
                          opacity: p.active ? 1 : 0.75,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                            <div>
                              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                {inGroup && replacedProd && (
                                  <span style={{ fontSize: "0.78rem", color: "#c2410c", fontWeight: 700 }}>
                                    ↳ Replaces {str(replacedProd.code)}
                                  </span>
                                )}
                                <strong style={{ fontSize: "1rem" }}>{str(p.name)}</strong>
                                <span style={{ fontSize: "0.78rem", background: "#f5f5f4", padding: "2px 6px", borderRadius: 4, fontFamily: "monospace", color: "#57534e" }}>
                                  {str(p.code)}
                                </span>
                                {p.stock_qty_pac !== undefined && (
                                  <span
                                    style={{
                                      fontSize: "0.75rem",
                                      fontWeight: 700,
                                      padding: "2px 8px",
                                      borderRadius: 12,
                                      background: Number(p.stock_qty_pac) > 0 ? "#dcfce7" : "#f1f5f9",
                                      color: Number(p.stock_qty_pac) > 0 ? "#166534" : "#64748b",
                                    }}
                                  >
                                    {Math.round(Number(p.stock_qty_pac) * 10000) / 10000} m
                                  </span>
                                )}
                                {p.is_focus_brand === true && (
                                  <span
                                    style={{
                                      fontSize: "0.75rem",
                                      fontWeight: 700,
                                      padding: "2px 8px",
                                      borderRadius: 12,
                                      background: "#fef3c7",
                                      color: "#92400e",
                                      border: "1px solid #fde68a",
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: 3,
                                    }}
                                  >
                                    ⭐ Focus Brand
                                  </span>
                                )}
                                <span
                                  style={{
                                    fontSize: "0.75rem",
                                    fontWeight: 600,
                                    padding: "2px 8px",
                                    borderRadius: 12,
                                    background: p.active ? "#dcfce7" : "#f1f5f9",
                                    color: p.active ? "#166534" : "#64748b",
                                  }}
                                >
                                  {p.active ? "Active" : "Inactive"}
                                </span>
                              </div>
                              <div style={{ fontSize: "0.85rem", color: "#78716c", marginTop: 4, display: "flex", gap: 14, flexWrap: "wrap" }}>
                                <span>Rate: <b>₹{str(p.rate)}</b> / {str(p.unit)}</span>
                                <span>Effective: <b>{p.effective_date ? dateLabel(p.effective_date) : "Original"}</b></span>
                                <span>Base: <b>{str(p.conversion)}</b> {str(p.base_unit)}</span>
                                <span>Fractional: <b>{p.fractional ? "Yes" : "No"}</b></span>
                                <span>Confirmed: <b>{p.confirmed ? "Yes" : "No"}</b></span>
                                {Boolean(p.itc_multiple) && <span>ITC Split: <b>{str(p.itc_multiple)} multiple</b></span>}
                                {Boolean(p.barcode) && (
                                  <span>
                                    {str(p.barcode).split(/[\s,;]+/).filter(Boolean).length > 1 ? "Barcodes: " : "Barcode: "}
                                    <b style={{ fontFamily: "monospace" }}>
                                      {str(p.barcode).split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean).join(", ")}
                                    </b>
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                            <Button
                              className="secondary"
                              onClick={() => toggleFocus(str(p.id), p.is_focus_brand === true)}
                              title={p.is_focus_brand ? "Remove from focus brands" : "Set as focus brand (prioritize to CDM first)"}
                              aria-label={p.is_focus_brand ? "Remove from focus brands" : "Set as focus brand"}
                              style={{
                                padding: "5px 10px",
                                fontSize: "0.82rem",
                                background: p.is_focus_brand ? "#fffbeb" : undefined,
                                borderColor: p.is_focus_brand ? "#fcd34d" : undefined,
                                color: p.is_focus_brand ? "#b45309" : undefined,
                              }}
                            >
                              <Star size={14} fill={p.is_focus_brand ? "#f59e0b" : "none"} color={p.is_focus_brand ? "#f59e0b" : "currentColor"} />
                            </Button>
                            <Button
                              className="secondary"
                              onClick={() => {
                                setEditingItem(isEditing ? null : { type: "products", id: str(p.id) });
                              }}
                              style={{ fontSize: "0.82rem", padding: "5px 12px" }}
                            >
                              {isEditing ? "Close" : "Edit"}
                            </Button>
                            <Button
                              className="secondary"
                              onClick={() => toggleStatus("products", str(p.id), Boolean(p.active))}
                              style={{ fontSize: "0.82rem", padding: "5px 12px" }}
                            >
                              {p.active ? "Deactivate" : "Reactivate"}
                            </Button>
                          </div>
                        </div>
                        {isEditing && (
                          <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px dashed #e7e5e4" }}>
                            <ProductRateEditor
                              product={p}
                              date={date}
                              existingProducts={cigaretteProducts}
                              onDone={() => setEditingItem(null)}
                            />
                          </div>
                        )}
                      </div>
                    );
                  };

                  return filteredGroups.map((group) => {
                    if (group.length === 1) {
                      return renderProductCard(group[0], false);
                    }
                    const root = group[0];
                    const rootId = str(root.id);
                    const nickname =
                      group.map((g) => str(g.group_nickname)).find((n) => n.trim().length > 0) ||
                      str(root.name);
                    const allBarcodes = Array.from(
                      new Set(
                        group.flatMap((g) =>
                          str(g.barcode)
                            .split(/[\s,;]+/)
                            .map((s) => s.trim())
                            .filter(Boolean),
                        ),
                      ),
                    );
                    const totalGroupStock = group.reduce(
                      (sum, g) => sum + Number(g.stock_qty_pac || 0),
                      0,
                    );
                    const isEditingNick = editingGroupId === rootId;

                    return (
                      <div
                        key={`group-${rootId}`}
                        style={{
                          border: "1.5px solid #fdba74",
                          borderRadius: 14,
                          padding: "12px 14px",
                          background: "#fffaf5",
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            flexWrap: "wrap",
                            gap: 10,
                            paddingBottom: 8,
                            borderBottom: "1px solid #fed7aa",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            {isEditingNick ? (
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                <input
                                  type="text"
                                  value={groupNicknameDraft}
                                  onChange={(e) => setGroupNicknameDraft(e.target.value)}
                                  placeholder="Group nickname (e.g. GFK RED NBUNDLE)"
                                  style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #fb923c", fontSize: "0.88rem", minWidth: 220 }}
                                  autoFocus
                                />
                                <Button
                                  className="primary"
                                  disabled={savingGroup}
                                  onClick={() => void saveGroupNickname(rootId)}
                                  style={{ padding: "4px 10px", fontSize: "0.78rem" }}
                                >
                                  {savingGroup ? "Saving…" : "Save"}
                                </Button>
                                <Button
                                  className="secondary"
                                  disabled={savingGroup}
                                  onClick={() => setEditingGroupId(null)}
                                  style={{ padding: "4px 10px", fontSize: "0.78rem" }}
                                >
                                  Cancel
                                </Button>
                              </div>
                            ) : (
                              <>
                                <strong style={{ fontSize: "1.02rem", color: "#9a3412" }}>
                                  {nickname}
                                </strong>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingGroupId(rootId);
                                    setGroupNicknameDraft(nickname);
                                  }}
                                  style={{
                                    background: "#fff",
                                    border: "1px solid #fdba74",
                                    borderRadius: 6,
                                    padding: "2px 8px",
                                    fontSize: "0.74rem",
                                    fontWeight: 600,
                                    color: "#9a3412",
                                    cursor: "pointer",
                                  }}
                                >
                                  Rename
                                </button>
                              </>
                            )}
                            <span
                              style={{
                                fontSize: "0.74rem",
                                fontWeight: 700,
                                padding: "2px 8px",
                                borderRadius: 999,
                                background: "#ffedd5",
                                color: "#9a3412",
                              }}
                            >
                              {group.length} linked codes · {Math.round(totalGroupStock * 10000) / 10000} m total
                            </span>
                          </div>
                          {allBarcodes.length > 0 && (
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: "0.78rem", color: "#78716c" }}>
                              <span>Barcodes:</span>
                              {allBarcodes.map((bc) => (
                                <span
                                  key={bc}
                                  style={{
                                    fontFamily: "monospace",
                                    fontWeight: 700,
                                    background: "#fff",
                                    border: "1px solid #e7e5e4",
                                    padding: "1px 6px",
                                    borderRadius: 5,
                                    color: "#292524",
                                  }}
                                >
                                  {bc}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                          {group.map((p) => renderProductCard(p, true))}
                        </div>
                      </div>
                    );
                  });
                })()}
              </>
            );
          })()}
        </div>
      )}

      {/* Tab: Confectionery Master */}
      {activeTab === "confectionery" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: "0.85rem", color: "#64748b" }}>
              Standard confectionery items (chocolates, candies, mints, biscuits) billed by pieces along with cigarettes.
            </div>
          </div>

          {confectioneryProducts.length === 0 ? (
            <div style={{ padding: "32px 0", textAlign: "center", color: "#78716c", background: "#f8fafc", borderRadius: 12, border: "1px dashed #cbd5e1", fontSize: "0.88rem" }}>
              No confectionery items in master yet. Click <b>+ Add new confectionery item</b> above to create one.
            </div>
          ) : (
            confectioneryProducts
              .filter((p) => {
                const q = searchQuery.trim().toLowerCase();
                if (!q) return true;
                return [p.name, p.code, p.brand, p.category, p.barcode].some((f) => str(f).toLowerCase().includes(q));
              })
              .map((p) => {
              const isEditing = editingItem?.type === "products" && editingItem?.id === str(p.id);
              return (
                <div
                  key={str(p.id)}
                  style={{
                    border: "1px solid #fed7aa",
                    borderRadius: 12,
                    padding: "14px 18px",
                    background: p.active ? "#ffffff" : "#fafaf9",
                    opacity: p.active ? 1 : 0.75,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: "1rem", color: "#0f172a" }}>{str(p.name)}</strong>
                          <span style={{ fontSize: "0.78rem", background: "#fef3c7", padding: "2px 6px", borderRadius: 4, fontFamily: "monospace", color: "#92400e" }}>
                            {str(p.code)}
                          </span>
                          <span
                            style={{
                              fontSize: "0.75rem",
                              fontWeight: 600,
                              padding: "2px 8px",
                              borderRadius: 12,
                              background: p.active ? "#dcfce7" : "#f1f5f9",
                              color: p.active ? "#166534" : "#64748b",
                            }}
                          >
                            {p.active ? "Active" : "Inactive"}
                          </span>
                        </div>
                        <div style={{ fontSize: "0.85rem", color: "#57534e", marginTop: 4, display: "flex", gap: 14, flexWrap: "wrap" }}>
                          <span>
                            Default Selling Rate: <strong style={{ color: "#0f172a" }}>₹{str(p.rate ?? "0.00")}</strong> / piece
                          </span>
                          <span>Fixed Unit: <b>piece</b></span>
                        </div>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <Button
                        className="secondary"
                        onClick={() => {
                          setEditingItem(isEditing ? null : { type: "products", id: str(p.id) });
                        }}
                        style={{ fontSize: "0.82rem", padding: "5px 12px" }}
                      >
                        {isEditing ? "Close" : "Edit"}
                      </Button>
                      <Button
                        className="secondary"
                        onClick={() => toggleStatus("products", str(p.id), Boolean(p.active))}
                        style={{ fontSize: "0.82rem", padding: "5px 12px", color: p.active ? "#dc2626" : "#16a34a" }}
                      >
                        {p.active ? "Deactivate" : "Activate"}
                      </Button>
                    </div>
                  </div>
                  {isEditing && (
                    <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid #fde68a" }}>
                      <ProductRateEditor
                        product={p}
                        date={date}
                        onDone={() => setEditingItem(null)}
                      />
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Tab 2: Salesmen */}
      {activeTab === "salesmen" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {salesmen
            .filter((s) => {
              const q = searchQuery.trim().toLowerCase();
              if (!q) return true;
              return [s.name, s.itc_id, s.beat_code, s.beat_name, s.phone].some((f) => str(f).toLowerCase().includes(q));
            })
            .map((s) => {
            const isEditing = editingItem?.type === "salesmen" && editingItem?.id === str(s.id);
            const phone = str(s.phone || (s.details as Row | undefined)?.phone);
            const rawRoute = str((s.details as Row | undefined)?.route || s.route);
            const route = rawRoute === "In Office" ? "Retail" : rawRoute;
            const limit = s.credit_limit !== null && s.credit_limit !== undefined
              ? `₹${str(s.credit_limit)}`
              : "No limit set";
            return (
              <div
                key={str(s.id)}
                style={{
                  border: "1px solid #e7e5e4",
                  borderRadius: 12,
                  padding: "14px 18px",
                  background: s.active ? "#ffffff" : "#fafaf9",
                  opacity: s.active ? 1 : 0.75,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong style={{ fontSize: "1rem" }}>{str(s.name)}</strong>
                      <span style={{ fontSize: "0.78rem", background: "#f5f5f4", padding: "2px 6px", borderRadius: 4, fontFamily: "monospace", color: "#57534e" }}>
                        {str(s.code)}
                      </span>
                      <span
                        style={{
                          fontSize: "0.75rem",
                          fontWeight: 600,
                          padding: "2px 8px",
                          borderRadius: 12,
                          background: s.active ? "#dcfce7" : "#f1f5f9",
                          color: s.active ? "#166534" : "#64748b",
                        }}
                      >
                        {s.active ? "Active" : "Inactive"}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: 16, marginTop: 4, fontSize: "0.85rem", color: "#78716c", flexWrap: "wrap" }}>
                      <span>Credit Policy: <b>{limit}</b></span>
                      {phone && <span>Phone: <b>{phone}</b></span>}
                      {route && <span>Route/Area: <b>{route}</b></span>}
                      {Boolean((s.details as Row | undefined)?.itc_id) && <span>ITC Salesman ID: <b>{str((s.details as Row).itc_id)}</b></span>}
                      {Boolean((s.details as Row | undefined)?.beat_name) && (
                        <span>
                          Beat: <b>{str((s.details as Row).beat_code)} - {str((s.details as Row).beat_name)}</b>
                        </span>
                      )}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <Button
                      className="secondary"
                      onClick={() => setEditingItem(isEditing ? null : { type: "salesmen", id: str(s.id) })}
                      style={{ fontSize: "0.82rem", padding: "5px 12px" }}
                    >
                      {isEditing ? "Close" : "Edit"}
                    </Button>
                    <Button
                      className="secondary"
                      onClick={() => toggleStatus("salesmen", str(s.id), s.active === true)}
                      style={{ fontSize: "0.82rem", padding: "5px 12px" }}
                    >
                      {s.active ? "Deactivate" : "Reactivate"}
                    </Button>
                  </div>
                </div>
                {isEditing && (
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px dashed #e7e5e4" }}>
                    <SalesmanPolicyEditor
                      salesman={s}
                      owner={owner}
                      onDone={() => setEditingItem(null)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Tab 4: Employees */}
      {activeTab === "employees" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {employees
            .filter((emp) => {
              const q = searchQuery.trim().toLowerCase();
              if (!q) return true;
              return [emp.name, emp.role, emp.phone].some((f) => str(f).toLowerCase().includes(q));
            })
            .map((emp) => {
            const isEditing = editingItem?.type === "employees" && editingItem.id === emp.id;
            return (
              <div
                key={emp.id}
                style={{
                  border: "1px solid #e7e5e4",
                  borderRadius: 12,
                  padding: "14px 18px",
                  background: emp.active ? "#ffffff" : "#fafaf9",
                  opacity: emp.active ? 1 : 0.75,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong style={{ fontSize: "1rem" }}>{emp.name}</strong>
                      <span style={{ fontSize: "0.75rem", fontWeight: 600, padding: "2px 8px", borderRadius: 12, background: "#e0f2fe", color: "#0369a1" }}>
                        {emp.role}
                      </span>
                      <span
                        style={{
                          fontSize: "0.75rem",
                          fontWeight: 600,
                          padding: "2px 8px",
                          borderRadius: 12,
                          background: emp.active ? "#dcfce7" : "#f1f5f9",
                          color: emp.active ? "#166534" : "#64748b",
                        }}
                      >
                        {emp.active ? "Active" : "Inactive"}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: 16, marginTop: 4, fontSize: "0.85rem", color: "#78716c", flexWrap: "wrap" }}>
                      {emp.phone && <span>Phone: <b>{emp.phone}</b></span>}
                      <span>Ready for Salaries & Advances in Others tab</span>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <Button
                      className="secondary"
                      onClick={() => setEditingItem(isEditing ? null : { type: "employees", id: emp.id })}
                      style={{ fontSize: "0.82rem", padding: "5px 12px", display: "inline-flex", alignItems: "center", gap: 5 }}
                    >
                      <Pencil size={13} /> {isEditing ? "Close Edit" : "Edit"}
                    </Button>
                    <Button
                      className="secondary"
                      onClick={() => toggleStatus("employees", emp.id, emp.active)}
                      style={{ fontSize: "0.82rem", padding: "5px 12px" }}
                    >
                      {emp.active ? "Deactivate" : "Reactivate"}
                    </Button>
                  </div>
                </div>
                {isEditing && (
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px dashed #e7e5e4" }}>
                    <EmployeeEditor
                      employee={emp}
                      onSave={async (updated) => {
                        try {
                          await api(
                            "employees/" + emp.id,
                            z.any(),
                            {
                              name: updated.name,
                              role: updated.role,
                              phone: updated.phone ?? "",
                            },
                            "PATCH"
                          );
                          await qc.invalidateQueries({ queryKey: ["employees"] });
                          setEditingItem(null);
                          showSuccess(`Employee "${updated.name}" updated successfully.`);
                        } catch (err) {
                          showError(err);
                        }
                      }}
                      onCancel={() => setEditingItem(null)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Tab 5: Foods Salesmen */}
      {activeTab === "foods_salesmen" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {foodsSalesmen
            .filter((fs) => {
              const q = searchQuery.trim().toLowerCase();
              if (!q) return true;
              return [fs.name, fs.territory, fs.phone].some((f) => str(f).toLowerCase().includes(q));
            })
            .map((fs) => {
            const isEditing = editingItem?.type === "foods_salesmen" && editingItem.id === fs.id;
            return (
              <div
                key={fs.id}
                style={{
                  border: "1px solid #e7e5e4",
                  borderRadius: 12,
                  padding: "14px 18px",
                  background: fs.active ? "#ffffff" : "#fafaf9",
                  opacity: fs.active ? 1 : 0.75,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong style={{ fontSize: "1rem" }}>{fs.name}</strong>
                      {fs.territory && (
                        <span style={{ fontSize: "0.75rem", fontWeight: 600, padding: "2px 8px", borderRadius: 12, background: "#fef3c7", color: "#92400e" }}>
                          {fs.territory}
                        </span>
                      )}
                      <span
                        style={{
                          fontSize: "0.75rem",
                          fontWeight: 600,
                          padding: "2px 8px",
                          borderRadius: 12,
                          background: fs.active ? "#dcfce7" : "#f1f5f9",
                          color: fs.active ? "#166534" : "#64748b",
                        }}
                      >
                        {fs.active ? "Active" : "Inactive"}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: 16, marginTop: 4, fontSize: "0.85rem", color: "#78716c", flexWrap: "wrap" }}>
                      {fs.phone && <span>Phone: <b>{fs.phone}</b></span>}
                      <span>Ready for Foods Collections in Others tab</span>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <Button
                      className="secondary"
                      onClick={() => setEditingItem(isEditing ? null : { type: "foods_salesmen", id: fs.id })}
                      style={{ fontSize: "0.82rem", padding: "5px 12px", display: "inline-flex", alignItems: "center", gap: 5 }}
                    >
                      <Pencil size={13} /> {isEditing ? "Close Edit" : "Edit"}
                    </Button>
                    <Button
                      className="secondary"
                      onClick={() => toggleStatus("foods_salesmen", fs.id, fs.active)}
                      style={{ fontSize: "0.82rem", padding: "5px 12px" }}
                    >
                      {fs.active ? "Deactivate" : "Reactivate"}
                    </Button>
                  </div>
                </div>
                {isEditing && (
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px dashed #e7e5e4" }}>
                    <FoodsSalesmanEditor
                      salesman={fs}
                      onSave={async (updated) => {
                        try {
                          await api(
                            "foods-salesmen/" + fs.id,
                            z.any(),
                            {
                              name: updated.name,
                              territory: updated.territory || undefined,
                              phone: updated.phone ?? "",
                            },
                            "PATCH"
                          );
                          await qc.invalidateQueries({ queryKey: ["foods-salesmen"] });
                          setEditingItem(null);
                          showSuccess(`Foods salesman "${updated.name}" updated successfully.`);
                        } catch (err) {
                          showError(err);
                        }
                      }}
                      onCancel={() => setEditingItem(null)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}




export function EmployeeEditor({
  employee,
  onSave,
  onCancel,
}: {
  employee: { id: string; name: string; role: string; phone?: string; active: boolean };
  onSave: (updated: { id: string; name: string; role: string; phone?: string; active: boolean }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(employee.name);
  const [role, setRole] = useState(employee.role);
  const [phone, setPhone] = useState(employee.phone ?? "");

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim()) return;
        onSave({
          ...employee,
          name: name.trim(),
          role: role.trim() || "Staff / Helper",
          phone: phone.trim(),
        });
      }}
    >
      <div className="form-grid">
        <Field label="Employee Full Name *">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Ramesh Kumar"
            required
          />
        </Field>
        <Field label="Designation / Role">
          <input
            value={role}
            onChange={(e) => setRole(e.target.value)}
            placeholder="e.g. Driver, Helper, Godown Worker"
          />
        </Field>
        <Field label="Contact Phone">
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="e.g. 9876543210"
          />
        </Field>
      </div>
      <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
        <Button type="submit" className="primary" style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
          Update Employee
        </Button>
        <Button className="secondary" onClick={onCancel} style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function FoodsSalesmanEditor({
  salesman,
  onSave,
  onCancel,
}: {
  salesman: { id: string; name: string; territory?: string; phone?: string; active: boolean };
  onSave: (updated: { id: string; name: string; territory?: string; phone?: string; active: boolean }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(salesman.name);
  const [territory, setTerritory] = useState(salesman.territory ?? "");
  const [phone, setPhone] = useState(salesman.phone ?? "");

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim()) return;
        onSave({
          ...salesman,
          name: name.trim(),
          territory: territory.trim() || "All Routes",
          phone: phone.trim(),
        });
      }}
    >
      <div className="form-grid">
        <Field label="Foods Salesman Name *">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Sunil Agrawal (Foods)"
            required
          />
        </Field>
        <Field label="Territory / Route">
          <input
            value={territory}
            onChange={(e) => setTerritory(e.target.value)}
            placeholder="e.g. Main Market, Route 1"
          />
        </Field>
        <Field label="Contact Phone">
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="e.g. 9823011221"
          />
        </Field>
      </div>
      <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
        <Button type="submit" className="primary" style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
          Update Foods Salesman
        </Button>
        <Button className="secondary" onClick={onCancel} style={{ fontSize: "0.85rem", padding: "6px 14px" }}>
          Cancel
        </Button>
      </div>
    </form>
  );
}


export function ProductRateEditor({
  product,
  date,
  defaultCategory = "CG-01 CIGARETTE",
  existingProducts = [],
  onDone,
  onCancel,
}: {
  product?: Row;
  date: string;
  defaultCategory?: "CG-01 CIGARETTE" | "CF-05 CONFECTIONERY";
  existingProducts?: Row[];
  onDone: () => void;
  onCancel?: () => void;
}) {
  const qc = useQueryClient();
  const isEdit = Boolean(product?.id);
  const [code, setCode] = useState(str(product?.code ?? ""));
  const [name, setName] = useState(str(product?.name ?? ""));
  const rawCat = str(product?.category);
  const category = rawCat === "confectionery" || rawCat === "CF-05 CONFECTIONERY"
    ? "CF-05 CONFECTIONERY"
    : (rawCat || defaultCategory);
  const isConf = category === "CF-05 CONFECTIONERY";
  const [rate, setRate] = useState(str(product?.rate ?? ""));
  const [barcode, setBarcode] = useState(str(product?.barcode ?? ""));
  const [effectiveDate, setEffectiveDate] = useState(date);
  const [fractional, setFractional] = useState(
    product ? product.fractional === true : !isConf,
  );
  const [confirmed, setConfirmed] = useState(true);
  const defaultMultiple = product?.itc_multiple
    ? Number(product.itc_multiple).toFixed(2)
    : str(product?.code) === "3531"
      ? "0.40"
      : ["3692", "3624", "3757", "3759", "3053", "3752", "3652", "3653", "4546"].includes(str(product?.code))
        ? "0.20"
        : "0.10";
  const [itcMultiple, setItcMultiple] = useState(defaultMultiple);
  const [isFocusBrand, setIsFocusBrand] = useState(product?.is_focus_brand === true);
  const [replacesProductId, setReplacesProductId] = useState(str(product?.replaces_product_id || ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        try {
          const cleanedRate = cleanDecimal(rate);
          if (!cleanedRate || D(cleanedRate).lte(0)) {
            throw new Error("Please enter a valid positive rate (₹ > 0).");
          }
          if (!confirmed) {
            throw new Error("Please confirm unit and effective rate before saving.");
          }
          let finalCode = code.trim();
          if (!isEdit) {
            const existingCodes = new Set(existingProducts.map((p) => str(p.code).trim().toUpperCase()));
            if (isConf && !finalCode) {
              const confItems = existingProducts.filter(
                (p) => str(p.category) === "CF-05 CONFECTIONERY" || str(p.category) === "confectionery",
              );
              let nextNum = confItems.reduce((max, p) => {
                const m = /^CONF-(\d+)$/i.exec(str(p.code).trim());
                return m ? Math.max(max, Number(m[1])) : max;
              }, 0) + 1;
              while (existingCodes.has(`CONF-${String(nextNum).padStart(2, "0")}`)) {
                nextNum++;
              }
              finalCode = `CONF-${String(nextNum).padStart(2, "0")}`;
            } else if (finalCode && existingCodes.has(finalCode.toUpperCase())) {
              throw new Error(`Product code "${finalCode.toUpperCase()}" already exists. Use Edit to update it.`);
            } else if (isConf && finalCode) {
              finalCode = finalCode.toUpperCase();
            }
          }
          if (!finalCode) {
            throw new Error("Please enter a product code.");
          }
          await api("products", rowSchema, {
            ...(isEdit ? { id: str(product?.id) } : {}),
            code: finalCode,
            name: name.trim(),
            barcode: barcode
              .split(/[\s,;]+/)
              .map((s) => s.trim())
              .filter(Boolean)
              .join(", ") || null,
            category,
            unit: isConf ? "piece" : "m",
            baseUnit: isConf ? "piece" : "m",
            conversion: "1",
            basis: "1",
            rate: cleanedRate,
            effectiveDate,
            fractional,
            confirmed,
            itcMultiple: itcMultiple ? cleanDecimal(itcMultiple) : itcMultiple,
            isFocusBrand,
            replacesProductId: replacesProductId || null,
          });
          await qc.invalidateQueries();
          onDone();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {/* Row 1: Effective date (small) | Category (small, read-only) | Code (small) | Name (remaining) */}
        <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
          <div style={{ width: 135, flexShrink: 0 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              Effective date *
            </label>
            <DateInput
              value={effectiveDate}
              onChange={setEffectiveDate}
              required
              style={{ width: "100%", justifyContent: "space-between", padding: "7px 10px", fontSize: 13, borderRadius: 6, border: "1px solid #cbd5e1" }}
            />
          </div>
          <div style={{ width: 175, flexShrink: 0 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              Category
            </label>
            <input
              type="text"
              value={category}
              readOnly
              style={{
                width: "100%",
                padding: "7px 10px",
                fontSize: 13,
                borderRadius: 6,
                border: "1px solid #cbd5e1",
                background: "#f1f5f9",
                color: "#475569",
                cursor: "not-allowed",
                fontWeight: 600,
              }}
            />
          </div>
          <div style={{ width: 110, flexShrink: 0 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              {!isEdit && isConf ? "Code (auto if blank)" : "Code *"}
            </label>
            <input
              type="text"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required={isEdit || !isConf}
              placeholder={isConf ? "Auto: CONF-XX" : "e.g. 3531"}
              style={{
                width: "100%",
                padding: "7px 10px",
                fontSize: 13,
                borderRadius: 6,
                border: "1px solid #cbd5e1",
                fontFamily: "monospace",
                fontWeight: 700,
              }}
            />
          </div>
          <div style={{ flex: 1, minWidth: 200 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              Name *
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              placeholder="Product name"
              style={{
                width: "100%",
                padding: "7px 10px",
                fontSize: 13,
                borderRadius: 6,
                border: "1px solid #cbd5e1",
                fontWeight: 600,
              }}
            />
          </div>
        </div>

        {/* Row 2: Fixed Unit (small) | Rate (₹ / m) * (small) | ITC Export Split Multiple * (small) | Barcodes / EANs (remaining) */}
        <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
          <div style={{ width: 80, flexShrink: 0 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              Fixed Unit
            </label>
            <input
              value={isConf ? "piece" : "m"}
              readOnly
              style={{
                width: "100%",
                padding: "7px 10px",
                fontSize: 13,
                borderRadius: 6,
                border: "1px solid #cbd5e1",
                background: "#f1f5f9",
                color: "#475569",
                cursor: "not-allowed",
                fontWeight: 600,
                textAlign: "center",
              }}
            />
          </div>
          <div style={{ width: 125, flexShrink: 0 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              Rate (₹ / {isConf ? "piece" : "m"}) *
            </label>
            <AmountInput
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              placeholder="e.g. 15.00"
              required
              style={{ width: "100%", padding: "7px 10px", fontSize: 13, borderRadius: 6, border: "1px solid #cbd5e1", fontWeight: 600 }}
            />
          </div>
          <div style={{ width: 175, flexShrink: 0 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              ITC Export Split Multiple *
            </label>
            <select
              value={itcMultiple}
              onChange={(e) => setItcMultiple(e.target.value)}
              style={{ width: "100%", padding: "7px 10px", fontSize: 13, borderRadius: 6, border: "1px solid #cbd5e1", fontWeight: 600 }}
            >
              <option value="0.40">0.40 multiple</option>
              <option value="0.20">0.20 multiple</option>
              <option value="0.10">0.10 multiple</option>
              <option value="1.00">1.00 multiple</option>
            </select>
          </div>
          <div style={{ flex: 1, minWidth: 200 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
              Barcodes / EANs (separated by space or comma)
            </label>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                value={barcode}
                onChange={(e) => setBarcode(e.target.value)}
                placeholder="e.g. 8901725123456, 8901725123457"
                style={{
                  flex: 1,
                  padding: "7px 10px",
                  fontSize: 13,
                  borderRadius: 6,
                  border: "1px solid #cbd5e1",
                  fontFamily: barcode ? "monospace" : "inherit",
                  fontWeight: barcode ? 700 : 400,
                }}
              />
              {barcode && (
                <button
                  type="button"
                  onClick={() => setBarcode("")}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#94a3b8",
                    cursor: "pointer",
                    padding: "4px",
                  }}
                  title="Clear barcodes"
                >
                  <X size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {!isConf && (
        <div style={{ marginTop: 10 }}>
          <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 4 }}>
            Replaces Old Product (optional — for Smart Split when old code runs out)
          </label>
          <select
            value={replacesProductId}
            onChange={(e) => setReplacesProductId(e.target.value)}
            style={{ width: "100%", padding: "8px 10px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 13 }}
          >
            <option value="">— None (standalone product) —</option>
            {existingProducts
              .filter((p) => str(p.id) !== str(product?.id))
              .map((p) => (
                <option key={str(p.id)} value={str(p.id)}>
                  {str(p.code)} — {str(p.name)}
                </option>
              ))}
          </select>
        </div>
      )}
      <div style={{ display: "flex", gap: 16, margin: "10px 0", flexWrap: "wrap" }}>
        <label
          className="checkbox"
          style={{
            fontWeight: isFocusBrand ? 600 : 400,
            color: isFocusBrand ? "#b45309" : undefined,
          }}
        >
          <input
            type="checkbox"
            checked={isFocusBrand}
            onChange={(e) => setIsFocusBrand(e.target.checked)}
          />{" "}
          ⭐ Focus Brand (prioritize to CDM first during ITC export)
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={fractional}
            onChange={(e) => setFractional(e.target.checked)}
          />{" "}
          Fractional quantities allowed (e.g. 12.5 m)
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />{" "}
          Confirm unit and effective rate
        </label>
      </div>
      {error && <p className="error">{error}</p>}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <Button className="primary" type="submit" disabled={busy}>
          {busy ? "Saving..." : isEdit ? "Save changes" : isConf ? "Add Confectionery Item" : "Save product configuration"}
        </Button>
        {(isEdit || onCancel) && (
          <Button className="secondary" type="button" onClick={onCancel ?? onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}


export function SalesmanPolicyEditor({
  salesman,
  owner = true,
  onDone,
}: {
  salesman: Row;
  owner?: boolean;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(str(salesman.name));
  const [limit, setLimit] = useState(str(salesman.credit_limit));
  const [enabled, setEnabled] = useState(
    salesman.credit_limit !== null && salesman.credit_limit !== undefined,
  );
  const [phone, setPhone] = useState(
    str(salesman.phone || (salesman.details as Row | undefined)?.phone),
  );
  const [route, setRoute] = useState(() => {
    const r = str((salesman.details as Row | undefined)?.route || salesman.route);
    return r === "In Office" ? "Retail" : r;
  });
  const [itcId, setItcId] = useState(str((salesman.details as Row | undefined)?.itc_id));
  const [beatCode, setBeatCode] = useState(str((salesman.details as Row | undefined)?.beat_code));
  const [beatName, setBeatName] = useState(str((salesman.details as Row | undefined)?.beat_name));
  const [active, setActive] = useState(salesman.active === true);

  // Customer Management State
  const customersQuery = useQuery({
    queryKey: ["salesman-customers", str(salesman.id)],
    queryFn: () => api(`itc/customers?salesmanId=${salesman.id}`, rowsSchema),
  });

  const [customerList, setCustomerList] = useState<Row[]>([]);
  const [selectedCustId, setSelectedCustId] = useState("");
  const [deletedCustIds, setDeletedCustIds] = useState<Set<string>>(new Set());
  const [addedCustomers, setAddedCustomers] = useState<{
    customerId: string;
    customerName: string;
    beatCode: string;
    beatName: string;
    isGst: boolean;
  }[]>([]);
  const [modifiedCustIdMap, setModifiedCustIdMap] = useState<Map<string, string>>(new Map());
  const [modifiedNameMap, setModifiedNameMap] = useState<Map<string, string>>(new Map());
  const [modifiedGstMap, setModifiedGstMap] = useState<Map<string, boolean>>(new Map());
  const [modifiedBeatCodeMap, setModifiedBeatCodeMap] = useState<Map<string, string>>(new Map());
  const [modifiedBeatNameMap, setModifiedBeatNameMap] = useState<Map<string, string>>(new Map());
  const [showAddCustomer, setShowAddCustomer] = useState(false);

  // New customer input in bottom
  const [newCustId, setNewCustId] = useState("");
  const [newCustName, setNewCustName] = useState("");
  const [newCustBeatCode, setNewCustBeatCode] = useState("");
  const [newCustBeatName, setNewCustBeatName] = useState("");
  const [newCustGst, setNewCustGst] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [changeSummary, setChangeSummary] = useState<string | null>(null);

  useEffect(() => {
    if (!changeSummary) return;
    const timer = setTimeout(() => setChangeSummary(null), 10000);
    return () => clearTimeout(timer);
  }, [changeSummary]);

  useEffect(() => {
    if (customersQuery.data) {
      setCustomerList(customersQuery.data);
      if (customersQuery.data.length > 0 && !selectedCustId) {
        setSelectedCustId(str(customersQuery.data[0].id));
      }
    }
  }, [customersQuery.data]);

  // Combined visible customers (initial minus deleted, plus added)
  const visibleCustomers: Row[] = [
    ...customerList
      .filter((c) => !deletedCustIds.has(str(c.id)))
      .map((c) => ({
        ...c,
        customer_id: modifiedCustIdMap.has(str(c.id))
          ? modifiedCustIdMap.get(str(c.id))
          : str(c.customer_id || ""),
        customer_name: modifiedNameMap.has(str(c.id))
          ? modifiedNameMap.get(str(c.id))
          : str(c.customer_name || ""),
        beat_code: modifiedBeatCodeMap.has(str(c.id))
          ? modifiedBeatCodeMap.get(str(c.id))
          : str(c.beat_code || ""),
        beat_name: modifiedBeatNameMap.has(str(c.id))
          ? modifiedBeatNameMap.get(str(c.id))
          : str(c.beat_name || ""),
        is_gst: modifiedGstMap.has(str(c.id))
          ? modifiedGstMap.get(str(c.id))
          : c.is_gst === true,
      })),
    ...addedCustomers.map((a, idx) => ({
      id: "temp-" + idx,
      customer_id: a.customerId,
      customer_name: a.customerName,
      beat_code: a.beatCode,
      beat_name: a.beatName,
      is_gst: a.isGst,
      isNew: true,
    })),
  ];

  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        setChangeSummary(null);

        try {
          const changes: string[] = [];
          if (name !== str(salesman.name)) changes.push(`Name changed to "${name}"`);
          if (phone !== str((salesman.details as Row | undefined)?.phone)) changes.push("Phone updated");
          if (route !== str((salesman.details as Row | undefined)?.route)) changes.push("Route updated");
          if (itcId !== str((salesman.details as Row | undefined)?.itc_id)) changes.push(`ITC ID updated to "${itcId}"`);
          if (beatCode !== str((salesman.details as Row | undefined)?.beat_code)) changes.push(`Beat Code updated to "${beatCode}"`);
          if (beatName !== str((salesman.details as Row | undefined)?.beat_name)) changes.push(`Beat Name updated to "${beatName}"`);
          if (active !== (salesman.active === true)) changes.push(`Active status: ${active ? "Active" : "Inactive"}`);

          if (enabled === (salesman.credit_limit !== null && salesman.credit_limit !== undefined)) {
            if (enabled && limit !== str(salesman.credit_limit)) {
              changes.push(`Credit limit set to ₹${limit}`);
            }
          } else {
            changes.push(enabled ? `Credit limit enforced: ₹${limit}` : "Credit limit disabled");
          }

          const parsedLimit = cleanDecimal(limit);
          const effectiveLimit = owner
            ? (enabled && parsedLimit) || null
            : (salesman.credit_limit ?? null);
          await api(
            "salesmen/" + salesman.id,
            rowSchema,
            {
              name,
              phone: phone.trim(),
              creditLimit: effectiveLimit,
              active,
              details: {
                ...(salesman.details as Row),
                phone: phone.trim(),
                route,
                itc_id: itcId,
                itc_name: name,
                beat_code: beatCode,
                beat_name: beatName,
              },
            },
            "PATCH",
          );

          // Handle deleted customers
          for (const delId of deletedCustIds) {
            const delRes = await fetch(`/api/v1/itc/customers/${delId}`, { method: "DELETE" });
            if (!delRes.ok) throw new Error(`Failed to delete customer (${delRes.status})`);
          }
          if (deletedCustIds.size > 0) changes.push(`Removed ${deletedCustIds.size} customer(s)`);

          // Handle new customer if "Add New Customer" is checked
          let pendingAddError = "";
          if (showAddCustomer) {
            const trimId = newCustId.trim();
            const trimName = newCustName.trim();
            if (!trimId || !trimName) {
              pendingAddError = "New customer not added: both Customer ID and Customer Name are required.";
            } else if (visibleCustomers.some((vc) => str(vc.customer_id).trim() === trimId)) {
              pendingAddError = `New customer not added: Customer ID "${trimId}" already exists.`;
            } else {
              try {
                await api(
                  "itc/customers",
                  rowSchema,
                  {
                    customerId: trimId,
                    customerName: trimName,
                    salesmanId: salesman.id,
                    beatCode: newCustBeatCode.trim() || beatCode || "",
                    beatName: newCustBeatName.trim() || beatName || "",
                    isGst: newCustGst,
                  },
                  "POST",
                );
                changes.push("Added 1 new customer");
                setNewCustId("");
                setNewCustName("");
                setNewCustBeatCode("");
                setNewCustBeatName("");
                setNewCustGst(false);
                setShowAddCustomer(false);
              } catch (addErr) {
                pendingAddError = addErr instanceof Error ? addErr.message : "Failed to add new customer.";
              }
            }
          }

          // Handle added customers
          for (const addC of addedCustomers) {
            await api(
              "itc/customers",
              rowSchema,
              {
                customerId: addC.customerId,
                customerName: addC.customerName,
                salesmanId: salesman.id,
                beatCode: addC.beatCode || beatCode || "",
                beatName: addC.beatName || beatName || "",
                isGst: addC.isGst,
              },
              "POST",
            );
          }
          if (addedCustomers.length > 0) changes.push(`Added ${addedCustomers.length} new customer(s)`);

          // Validate modified customer IDs (non-empty and unique)
          const seenCustIds = new Set<string>();
          for (const vc of visibleCustomers) {
            const cid = str(vc.customer_id).trim();
            if (!cid) {
              setError("Customer ID cannot be empty.");
              setBusy(false);
              return;
            }
            if (seenCustIds.has(cid)) {
              setError(`Duplicate Customer ID "${cid}". Each customer must have a unique ID.`);
              setBusy(false);
              return;
            }
            seenCustIds.add(cid);
          }

          // Handle modified customers (customerId, customerName, GST tag, beatCode, beatName)
          const allModifiedIds = new Set([
            ...modifiedCustIdMap.keys(),
            ...modifiedNameMap.keys(),
            ...modifiedGstMap.keys(),
            ...modifiedBeatCodeMap.keys(),
            ...modifiedBeatNameMap.keys(),
          ]);
          let updatedCustCount = 0;
          for (const modId of allModifiedIds) {
            if (!deletedCustIds.has(modId)) {
              const payload: Record<string, unknown> = {};
              if (modifiedCustIdMap.has(modId)) payload.customerId = (modifiedCustIdMap.get(modId) ?? "").trim();
              if (modifiedNameMap.has(modId)) payload.customerName = modifiedNameMap.get(modId);
              if (modifiedGstMap.has(modId)) payload.isGst = modifiedGstMap.get(modId);
              if (modifiedBeatCodeMap.has(modId)) payload.beatCode = modifiedBeatCodeMap.get(modId);
              if (modifiedBeatNameMap.has(modId)) payload.beatName = modifiedBeatNameMap.get(modId);
              if (Object.keys(payload).length > 0) {
                await api(`itc/customers/${modId}`, rowSchema, payload, "PATCH");
                updatedCustCount++;
              }
            }
          }
          if (updatedCustCount > 0) changes.push(`Updated ${updatedCustCount} customer(s) details/beat`);

          await qc.invalidateQueries();
          setDeletedCustIds(new Set());
          setAddedCustomers([]);
          setModifiedCustIdMap(new Map());
          setModifiedNameMap(new Map());
          setModifiedGstMap(new Map());
          setModifiedBeatCodeMap(new Map());
          setModifiedBeatNameMap(new Map());
          if (pendingAddError) setError(pendingAddError);
          customersQuery.refetch();

          if (changes.length === 0) changes.push("Details saved (no data values modified)");
          setChangeSummary(changes.join(" · "));
        } catch (err: unknown) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="form-grid">
        <Field label="Salesman display name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </Field>
        <Field label="Phone number">
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="e.g. 9848012345"
          />
        </Field>
        <Field label="Route / Area">
          <select
            value={route === "Direct to Customers" ? "Direct to Customers" : "Retail"}
            onChange={(e) => setRoute(e.target.value)}
          >
            <option value="Retail">Retail</option>
            <option value="Direct to Customers">Direct to Customers</option>
          </select>
        </Field>
        <Field label="ITC Salesman ID (for sync)">
          <input
            value={itcId}
            onChange={(e) => setItcId(e.target.value)}
            placeholder="e.g. 1HG2"
          />
        </Field>
        <Field label="Beat Code">
          <input
            value={beatCode}
            onChange={(e) => setBeatCode(e.target.value)}
            placeholder="e.g. 01"
          />
        </Field>
        <Field label="Beat Name">
          <input
            value={beatName}
            onChange={(e) => setBeatName(e.target.value)}
            placeholder="e.g. TOWN BEAT"
          />
        </Field>
      </div>

      <div style={{ margin: "14px 0" }}>
        <label className="checkbox" style={{ opacity: owner ? 1 : 0.7 }}>
          <input
            type="checkbox"
            checked={enabled}
            disabled={!owner}
            onChange={(e) => setEnabled(e.target.checked)}
          />{" "}
          Enforce Maximum Outstanding Credit Policy (₹){!owner ? " (Owner only)" : ""}
        </label>
        <label className="checkbox" style={{ marginLeft: 20 }}>
          <input
            type="checkbox"
            checked={active}
            onChange={(e) => setActive(e.target.checked)}
          />{" "}
          Active (Salesman can be billed)
        </label>
      </div>

      {enabled && (
        <Field label={`Maximum Outstanding Balance Limit (₹)${!owner ? " (Owner only)" : ""}`}>
          <AmountInput
            value={limit}
            disabled={!owner}
            onChange={(e) => setLimit(e.target.value)}
            placeholder="e.g. 50000.00"
          />
        </Field>
      )}

      {/* Customers Section */}
      <div style={{ marginTop: 14, padding: "12px 14px", border: "1px solid #e2e8f0", borderRadius: 8, background: "#f8fafc" }}>
        {(() => {
          const distinctBeats = Array.from(new Set(visibleCustomers.map((c) => str(c.beat_code)).filter(Boolean)));
          const isMultiBeat = distinctBeats.length > 1;
          return (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, flexWrap: "wrap", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: "0.9rem", color: "#334155" }}>
                  Assigned Customers ({visibleCustomers.length})
                </strong>
                <span style={{
                  fontSize: "0.74rem",
                  fontWeight: 600,
                  padding: "2px 8px",
                  borderRadius: 12,
                  background: isMultiBeat ? "#fef3c7" : "#e0f2fe",
                  color: isMultiBeat ? "#92400e" : "#0369a1",
                  border: isMultiBeat ? "1px solid #fde68a" : "1px solid #bae6fd",
                }}>
                  {isMultiBeat ? `Covers ${distinctBeats.length} Beats: ${distinctBeats.join(", ")}` : distinctBeats.length === 1 ? `Single Beat: Beat ${distinctBeats[0]}` : "No Beat Assigned"}
                </span>
              </div>
              <span style={{ fontSize: "0.78rem", color: "#64748b" }}>
                Used for ITC Export auto-split & capping
              </span>
            </div>
          );
        })()}

        {visibleCustomers.length > 0 ? (
          <div>
            {(() => {
              const cust = visibleCustomers.find((c) => str(c.id) === selectedCustId) || visibleCustomers[0];
              const effectiveCustId = cust ? str(cust.id) : "";
              return (
                <div style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 8, padding: "10px 12px", marginBottom: 10 }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
                    <div style={{ flex: "1.2 1 180px", minWidth: 160 }}>
                      <label style={{ display: "block", fontSize: "0.72rem", color: "#64748b", fontWeight: 700, marginBottom: 3, textTransform: "uppercase" }}>
                        Select Customer ({visibleCustomers.length})
                      </label>
                      <select
                        value={effectiveCustId}
                        onChange={(e) => setSelectedCustId(e.target.value)}
                        style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", background: "#f8fafc", height: 32 }}
                      >
                        {visibleCustomers.map((c) => {
                          const bCode = str(c.beat_code);
                          const bName = str(c.beat_name);
                          const beatDisplay = bCode || bName ? `Beat ${bCode || "—"} (${bName || "No name"})` : "No beat";
                          return (
                            <option key={str(c.id)} value={str(c.id)}>
                              {str(c.customer_name)} ({str(c.customer_id)}) — {beatDisplay}{c.is_gst ? " [GST]" : ""}{c.isNew ? " (New)" : ""}
                            </option>
                          );
                        })}
                      </select>
                    </div>

                    {cust && (
                      <>
                        <div style={{ flex: "1 1 130px", minWidth: 110 }}>
                          <label style={{ display: "block", fontSize: "0.72rem", color: "#64748b", fontWeight: 700, marginBottom: 3, textTransform: "uppercase" }}>
                            Customer ID
                          </label>
                          <input
                            value={str(cust.customer_id || "")}
                            onChange={(e) => {
                              const val = e.target.value;
                              if (effectiveCustId.startsWith("temp-")) {
                                const idx = parseInt(effectiveCustId.replace("temp-", ""), 10);
                                setAddedCustomers((prev) => prev.map((a, i) => (i === idx ? { ...a, customerId: val } : a)));
                              } else {
                                setModifiedCustIdMap((prev) => new Map(prev).set(effectiveCustId, val));
                              }
                            }}
                            placeholder="Customer ID"
                            style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32 }}
                          />
                        </div>

                        <div style={{ flex: "1.5 1 180px", minWidth: 150 }}>
                          <label style={{ display: "block", fontSize: "0.72rem", color: "#64748b", fontWeight: 700, marginBottom: 3, textTransform: "uppercase" }}>
                            Customer Name
                          </label>
                          <input
                            value={str(cust.customer_name || "")}
                            onChange={(e) => {
                              const val = e.target.value;
                              if (effectiveCustId.startsWith("temp-")) {
                                const idx = parseInt(effectiveCustId.replace("temp-", ""), 10);
                                setAddedCustomers((prev) => prev.map((a, i) => (i === idx ? { ...a, customerName: val } : a)));
                              } else {
                                setModifiedNameMap((prev) => new Map(prev).set(effectiveCustId, val));
                              }
                            }}
                            placeholder="Customer name"
                            style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32 }}
                          />
                        </div>

                        <div style={{ flex: "0.6 1 65px", minWidth: 60, maxWidth: 85 }}>
                          <label style={{ display: "block", fontSize: "0.72rem", color: "#64748b", fontWeight: 700, marginBottom: 3, textTransform: "uppercase" }}>
                            Beat Code
                          </label>
                          <input
                            value={str(cust.beat_code || "")}
                            onChange={(e) => {
                              const val = e.target.value;
                              if (effectiveCustId.startsWith("temp-")) {
                                const idx = parseInt(effectiveCustId.replace("temp-", ""), 10);
                                setAddedCustomers((prev) => prev.map((a, i) => (i === idx ? { ...a, beatCode: val } : a)));
                              } else {
                                setModifiedBeatCodeMap((prev) => new Map(prev).set(effectiveCustId, val));
                              }
                            }}
                            placeholder="e.g. 15"
                            style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32 }}
                          />
                        </div>

                        <div style={{ flex: "1.2 1 130px", minWidth: 110 }}>
                          <label style={{ display: "block", fontSize: "0.72rem", color: "#64748b", fontWeight: 700, marginBottom: 3, textTransform: "uppercase" }}>
                            Beat Name
                          </label>
                          <input
                            value={str(cust.beat_name || "")}
                            onChange={(e) => {
                              const val = e.target.value;
                              if (effectiveCustId.startsWith("temp-")) {
                                const idx = parseInt(effectiveCustId.replace("temp-", ""), 10);
                                setAddedCustomers((prev) => prev.map((a, i) => (i === idx ? { ...a, beatName: val } : a)));
                              } else {
                                setModifiedBeatNameMap((prev) => new Map(prev).set(effectiveCustId, val));
                              }
                            }}
                            placeholder="e.g. MLG BEAT"
                            style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32 }}
                          />
                        </div>

                        <Button
                          className="secondary"
                          type="button"
                          onClick={() => {
                            if (!effectiveCustId) return;
                            const newGst = !cust.is_gst;
                            if (effectiveCustId.startsWith("temp-")) {
                              const idx = parseInt(effectiveCustId.replace("temp-", ""), 10);
                              setAddedCustomers((prev) =>
                                prev.map((a, i) => (i === idx ? { ...a, isGst: newGst } : a))
                              );
                            } else {
                              setModifiedGstMap((prev) => new Map(prev).set(effectiveCustId, newGst));
                            }
                          }}
                          style={{
                            padding: "5px 10px",
                            fontSize: "0.8rem",
                            fontWeight: 600,
                            backgroundColor: cust.is_gst ? "#fef3c7" : "#f1f5f9",
                            color: cust.is_gst ? "#92400e" : "#475569",
                            borderColor: cust.is_gst ? "#f59e0b" : "#cbd5e1",
                            height: 32,
                            whiteSpace: "nowrap",
                          }}
                          title="Toggle GST status (GST customers are never capped during ITC export)"
                        >
                          {cust.is_gst ? "Tag: GST" : "Tag: Non-GST"}
                        </Button>

                        <Button
                          className="secondary"
                          type="button"
                          onClick={() => {
                            if (!effectiveCustId) return;
                            if (effectiveCustId.startsWith("temp-")) {
                              const idx = parseInt(effectiveCustId.replace("temp-", ""), 10);
                              setAddedCustomers((prev) => prev.filter((_, i) => i !== idx));
                            } else {
                              setDeletedCustIds((prev) => new Set(prev).add(effectiveCustId));
                            }
                            const remaining = visibleCustomers.filter((c) => str(c.id) !== effectiveCustId);
                            setSelectedCustId(remaining.length > 0 ? str(remaining[0].id) : "");
                          }}
                          style={{ color: "#dc2626", borderColor: "#fca5a5", padding: "5px 10px", fontSize: "0.8rem", height: 32, whiteSpace: "nowrap" }}
                          title="Remove customer from this salesman"
                        >
                          <Trash2 size={13} /> Delete
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })()}
          </div>
        ) : (
          <p style={{ fontSize: "0.85rem", color: "#64748b", margin: "6px 0 10px 0" }}>
            No customers currently assigned to this salesman. Check "+ Add new customer" below to add one.
          </p>
        )}

        <div style={{ marginTop: 6 }}>
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: "0.8rem",
              fontWeight: 600,
              cursor: "pointer",
              color: showAddCustomer ? "#0369a1" : "#475569",
              userSelect: "none",
              padding: "3px 8px",
              borderRadius: 5,
              background: showAddCustomer ? "#e0f2fe" : "transparent",
              border: showAddCustomer ? "1px solid #bae6fd" : "1px solid transparent",
              transition: "all 0.15s ease",
            }}
          >
            <input
              type="checkbox"
              checked={showAddCustomer}
              onChange={(e) => setShowAddCustomer(e.target.checked)}
              style={{ accentColor: "#0284c7", cursor: "pointer", width: 14, height: 14 }}
            />
            <span>+ Add new customer</span>
          </label>
        </div>

        {showAddCustomer && (
          <div style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap", marginTop: 8, padding: "10px 12px", background: "#f1f5f9", borderRadius: 6, border: "1px dashed #cbd5e1" }}>
            <div style={{ flex: 1, minWidth: 100 }}>
              <label style={{ display: "block", fontSize: "0.72rem", color: "#475569", marginBottom: 3, fontWeight: 700 }}>
                CUSTOMER ID
              </label>
              <input
                value={newCustId}
                onChange={(e) => setNewCustId(e.target.value)}
                placeholder="e.g. 1HGC999"
                style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32, background: "#fff" }}
              />
            </div>
            <div style={{ flex: 2, minWidth: 140 }}>
              <label style={{ display: "block", fontSize: "0.72rem", color: "#475569", marginBottom: 3, fontWeight: 700 }}>
                CUSTOMER NAME / SHOP NAME
              </label>
              <input
                value={newCustName}
                onChange={(e) => setNewCustName(e.target.value)}
                placeholder="e.g. NEW SAI KIRANAM"
                style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32, background: "#fff" }}
              />
            </div>
            <div style={{ flex: 1, minWidth: 70, maxWidth: 90 }}>
              <label style={{ display: "block", fontSize: "0.72rem", color: "#475569", marginBottom: 3, fontWeight: 700 }}>
                BEAT CODE
              </label>
              <input
                value={newCustBeatCode}
                onChange={(e) => setNewCustBeatCode(e.target.value)}
                placeholder={beatCode || "e.g. 15"}
                style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32, background: "#fff" }}
              />
            </div>
            <div style={{ flex: 1.5, minWidth: 110 }}>
              <label style={{ display: "block", fontSize: "0.72rem", color: "#475569", marginBottom: 3, fontWeight: 700 }}>
                BEAT NAME
              </label>
              <input
                value={newCustBeatName}
                onChange={(e) => setNewCustBeatName(e.target.value)}
                placeholder={beatName || "e.g. MLG BEAT"}
                style={{ width: "100%", padding: "5px 8px", borderRadius: 4, border: "1px solid #cbd5e1", fontSize: "0.84rem", height: 32, background: "#fff" }}
              />
            </div>
            <div style={{ display: "flex", alignItems: "center", height: 32 }}>
              <label className="checkbox" style={{ fontSize: "0.8rem", fontWeight: 600, color: newCustGst ? "#92400e" : "#475569" }}>
                <input
                  type="checkbox"
                  checked={newCustGst}
                  onChange={(e) => setNewCustGst(e.target.checked)}
                />{" "}
                GST Customer
              </label>
            </div>
          </div>
        )}
      </div>

      {error && <p className="error" style={{ marginTop: 10 }}>{error}</p>}

      <div style={{ display: "flex", gap: 8, marginTop: 14, alignItems: "center" }}>
        <Button className="primary" type="submit" disabled={busy}>
          {busy ? "Saving..." : "Save details & credit policy"}
        </Button>
        <Button className="secondary" type="button" onClick={onDone}>
          Close
        </Button>
      </div>

      {changeSummary && (
        <div style={{ marginTop: 12, padding: "10px 14px", borderRadius: 8, background: "#f0fdf4", border: "1px solid #86efac", color: "#166534", fontSize: "0.88rem", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span>✓ {changeSummary}</span>
          <button
            type="button"
            onClick={() => setChangeSummary(null)}
            style={{ background: "none", border: "none", cursor: "pointer", fontSize: "1.1rem", lineHeight: 1, color: "#166534", fontWeight: "bold", padding: "0 4px" }}
            aria-label="Close message"
          >
            ×
          </button>
        </div>
      )}
    </form>
  );
}


export function MasterForm({
  kind,
  date,
  owner = true,
  onDone,
}: {
  kind: "products" | "salesmen" | "accounts";
  date: string;
  owner?: boolean;
  onDone: () => void;
}) {
  if (kind === "products") {
    return (
      <ProductRateEditor
        date={date}
        defaultCategory="CG-01 CIGARETTE"
        onDone={onDone}
      />
    );
  }

  const [form, setForm] = useState<Record<string, string>>({
    type: "cash",
    route: "Retail",
  });
  const [creditLimitEnabled, setCreditLimitEnabled] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();

  useEffect(() => {
    if (error !== "Saved.") return;
    const timer = setTimeout(() => setError(""), 10000);
    return () => clearTimeout(timer);
  }, [error]);

  return (
    <form
      className="master-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        try {
          if (kind === "salesmen") {
            const limit = owner && creditLimitEnabled ? form.creditLimit?.trim() : "";
            await api(kind, rowSchema, {
              code: form.code?.trim(),
              name: form.name?.trim(),
              active: true,
              creditLimit: limit || null,
              details: {
                phone: form.phone?.trim() ?? "",
                route: form.route?.trim() || "Retail",
                itc_id: form.itcId?.trim() ?? "",
                beat_code: form.beatCode?.trim() ?? "",
                beat_name: form.beatName?.trim() ?? "",
              },
            });
          } else {
            await api(kind, rowSchema, {
              name: form.name?.trim(),
              type: form.type || "cash",
              holder: form.holder?.trim(),
              allowOverdraft: false,
            });
          }
          await qc.invalidateQueries();
          setError("Saved.");
          onDone();
        } catch (err: unknown) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {kind === "salesmen" ? (
        <>
          <div className="form-grid">
            <Field label="Salesman code *">
              <input
                value={form.code ?? ""}
                onChange={(e) => setForm({ ...form, code: e.target.value })}
                placeholder="e.g. S01"
                required
              />
            </Field>
            <Field label="Salesman display name *">
              <input
                value={form.name ?? ""}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="e.g. Rahul Sharma"
                required
              />
            </Field>
            <Field label="Phone number">
              <input
                value={form.phone ?? ""}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
                placeholder="e.g. 9848012345"
              />
            </Field>
            <Field label="Route / Area">
              <select
                value={form.route === "Direct to Customers" ? "Direct to Customers" : "Retail"}
                onChange={(e) => setForm({ ...form, route: e.target.value })}
              >
                <option value="Retail">Retail</option>
                <option value="Direct to Customers">Direct to Customers</option>
              </select>
            </Field>
            <Field label="ITC Salesman ID (for sync)">
              <input
                value={form.itcId ?? ""}
                onChange={(e) => setForm({ ...form, itcId: e.target.value })}
                placeholder="e.g. 1HG2"
              />
            </Field>
            <Field label="Beat Code">
              <input
                value={form.beatCode ?? ""}
                onChange={(e) => setForm({ ...form, beatCode: e.target.value })}
                placeholder="e.g. 01"
              />
            </Field>
            <Field label="Beat Name">
              <input
                value={form.beatName ?? ""}
                onChange={(e) => setForm({ ...form, beatName: e.target.value })}
                placeholder="e.g. TOWN BEAT"
              />
            </Field>
          </div>

          <div style={{ margin: "14px 0" }}>
            <label className="checkbox" style={{ opacity: owner ? 1 : 0.7 }}>
              <input
                type="checkbox"
                checked={creditLimitEnabled}
                disabled={!owner}
                onChange={(e) => setCreditLimitEnabled(e.target.checked)}
              />{" "}
              Enforce Maximum Outstanding Credit Policy (₹){!owner ? " (Owner only)" : ""}
            </label>
          </div>

          {creditLimitEnabled && (
            <Field label={`Maximum Outstanding Balance Limit (₹)${!owner ? " (Owner only)" : ""}`}>
              <AmountInput
                value={form.creditLimit ?? ""}
                disabled={!owner}
                onChange={(e) => setForm({ ...form, creditLimit: e.target.value })}
                placeholder="e.g. 50000.00"
              />
            </Field>
          )}
        </>
      ) : (
        <div className="form-grid">
          <Field label="name *">
            <input
              value={form.name ?? ""}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="e.g. Main Cash Drawer"
              required
            />
          </Field>
          <Field label="type *">
            <select
              value={form.type}
              onChange={(e) => setForm({ ...form, type: e.target.value })}
            >
              <option value="cash">Physical cash</option>
              <option value="bank">Bank</option>
            </select>
          </Field>
          <Field label="holder *">
            <input
              value={form.holder ?? ""}
              onChange={(e) => setForm({ ...form, holder: e.target.value })}
              placeholder="e.g. Manager / SBI"
              required
            />
          </Field>
        </div>
      )}

      {error && (
        <p role="status" className={error === "Saved." ? "success" : "error"}>
          {error}
        </p>
      )}

      <Button type="submit" className="primary" disabled={busy}>
        {busy ? "Saving…" : `Save ${kind === "accounts" ? "money account" : "salesman"}`}
      </Button>
    </form>
  );
}
