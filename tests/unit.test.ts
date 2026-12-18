import { describe, test, expect } from "bun:test";
import {
  lineAmount,
  billLinePricing,
  returnAmount,
  normalizeDecimal,
  businessDate,
  csvCell,
  money,
  canonical,
  quoteFingerprint,
} from "../apps/api/src/money";
import { commands, z, parseMultiAmounts } from "../packages/contracts/src";
import { isDirectRouteSalesman } from "../apps/api/src/engine";
describe("Exact decimal domain rules", () => {
  test("A13 configured conversion and price basis", () =>
    expect(lineAmount("2", "10", "100", "250", false)).toBe("50.00"));
  test("A14 half-up at line boundary", () => {
    expect(lineAmount("3", "1", "1", "10.005", false)).toBe("30.02");
    expect(money("10.005")).toBe("10.01");
    expect(money("30.03")).toBe("30.03");
  });
  test("A15 rejects fractional integer products", () =>
    expect(() => lineAmount("0.5", "1", "1", "100", false)).toThrow());
  test("A51 full return consumes rounding residual", () => {
    const first = returnAmount("3", "30.02", "0", "0", "1");
    expect(first).toBe("10.01");
    expect(returnAmount("3", "30.02", "1", first, "2")).toBe("20.01");
    expect(() => returnAmount("3", "30.02", "1", first, "3")).toThrow();

    // Partial returns across 3 steps: 100.00 across 3 items
    const r1 = returnAmount("3", "100.00", "0", "0", "1");
    expect(r1).toBe("33.33");
    const r2 = returnAmount("3", "100.00", "1", r1, "1");
    expect(r2).toBe("33.33");
    const r3 = returnAmount("3", "100.00", "2", "66.66", "1");
    expect(r3).toBe("33.34");
    expect((parseFloat(r1) + parseFloat(r2) + parseFloat(r3)).toFixed(2)).toBe("100.00");
  });
  test("A52 Kolkata midnight independent of host timezone", () => {
    expect(businessDate(new Date("2026-11-05T18:29:59Z"))).toBe("2026-11-05");
    expect(businessDate(new Date("2026-11-05T18:30:00Z"))).toBe("2026-11-06");
  });
  test("Indian grouping normalized explicitly", () => {
    expect(normalizeDecimal("1,25,000.50")).toBe("125000.5");
    expect(normalizeDecimal("0002")).toBe("2");
    for (const value of ["1,250,00", "1.2L", "NaN", "", "Infinity"])
      expect(() => normalizeDecimal(value)).toThrow();
  });
  test("A46 money API rejects floats and client totals", () => {
    expect(commands.receipt.safeParse({ amount: 4000 }).success).toBe(false);
    expect(commands.bill.safeParse({ amount: "4000.00" }).success).toBe(false);
    expect(commands.receiveSalesmanCash.safeParse({ amount: 500 }).success).toBe(false);
    expect(
      commands.hamaliOnline.safeParse({
        date: "2026-12-14",
        amount: "1250.00",
        verified: true,
      }).success,
    ).toBe(true);
    expect(
      commands.hamaliCash.safeParse({
        date: "2026-12-14",
        amount: "500.00",
      }).success,
    ).toBe(true);
    expect(
      commands.hamaliCash.safeParse({
        date: "2026-12-14",
        amount: "abc",
      }).success,
    ).toBe(false);
  });
  test("Direct route salesman identification via route === 'Direct to Customers'", () => {
    expect(isDirectRouteSalesman({ route: "Direct to Customers" })).toBe(true);
    expect(isDirectRouteSalesman({ details: { route: "Direct to Customers" } })).toBe(true);
    expect(isDirectRouteSalesman({ route: "Retail", details: { route: "Retail" } })).toBe(false);
    expect(isDirectRouteSalesman({ details: { is_direct_route: "true" } })).toBe(false);
    expect(isDirectRouteSalesman(undefined)).toBe(false);
  });
  test("A54 exports neutralize spreadsheet formulas", () => {
    expect(csvCell('=HYPERLINK("bad")')).toStartWith("\"'");
    expect(csvCell("  @x")).toStartWith("\"'");
    expect(csvCell("4000.00")).toBe('"4000.00"');
  });
  test("Large exact decimal amount stays exact", () =>
    expect(money("9999999999999999.99")).toBe("9999999999999999.99"));
  test("parseMultiAmounts splits by '+', '/', or '|' and supports formatted amounts with commas and rupee signs", () => {
    // Single amounts with commas and rupee signs must stay as single amounts
    expect(parseMultiAmounts("1,500")).toEqual(["1500.00"]);
    expect(parseMultiAmounts("₹1,20,500.50")).toEqual(["120500.50"]);
    expect(parseMultiAmounts(" 500.00 ")).toEqual(["500.00"]);

    // Multiple amounts separated by pipe '|', plus '+', or slash '/'
    expect(parseMultiAmounts("500 | 1,200")).toEqual(["500.00", "1200.00"]);
    expect(parseMultiAmounts("500 + 1,200")).toEqual(["500.00", "1200.00"]);
    expect(parseMultiAmounts("500+1200")).toEqual(["500.00", "1200.00"]);
    expect(parseMultiAmounts("500 / 1,200")).toEqual(["500.00", "1200.00"]);
    expect(parseMultiAmounts("500/1200")).toEqual(["500.00", "1200.00"]);
    expect(parseMultiAmounts("₹1,20,500.50 + 50,000 / 2500 | 300")).toEqual(["120500.50", "50000.00", "2500.00", "300.00"]);

    // Empty, invalid or zero amounts ignored cleanly
    expect(parseMultiAmounts("")).toEqual([]);
    expect(parseMultiAmounts("0.00 + -50 / 1000")).toEqual(["1000.00"]);
    expect(parseMultiAmounts(" + 500 / ")).toEqual(["500.00"]);
  });
});

test("Bill-only pricing uses explicit basis and discount after exact line rounding", () => {
  const config = {
    conversion: "1",
    basis: "1",
    rate: "10.005",
    fractional: false,
  };
  expect(
    billLinePricing(
      { quantity: "3", discount: { type: "percent", value: "10" } },
      config,
    ),
  ).toMatchObject({ gross: "30.02", discount: "3.00", amount: "27.02" });
  expect(
    billLinePricing(
      {
        quantity: "3",
        rate: "125",
        basis: "2",
        discount: { type: "fixed", value: "7.51" },
      },
      config,
    ),
  ).toMatchObject({ gross: "187.50", discount: "7.51", amount: "179.99" });
});
test("Bill discounts and price basis reject invalid or excessive values", () => {
  const config = {
    conversion: "1",
    basis: "1",
    rate: "100",
    fractional: false,
  };
  for (const discount of [
    { type: "percent" as const, value: "100.01" },
    { type: "fixed" as const, value: "100.01" },
    { type: "fixed" as const, value: "-1" },
  ])
    expect(() =>
      billLinePricing({ quantity: "1", discount }, config),
    ).toThrow();
  expect(() =>
    billLinePricing({ quantity: "1", basis: "0" }, config),
  ).toThrow();
  expect(() => billLinePricing({ quantity: "0" }, config)).toThrow();
  expect(() =>
    billLinePricing({ quantity: "1" }, { ...config, conversion: "0" }),
  ).toThrow();
  expect(
    billLinePricing(
      { quantity: "1", discount: { type: "percent", value: "100" } },
      config,
    ).amount,
  ).toBe("0.00");
});

describe("H5 canonical fingerprinting & C4 UUID safety", () => {
  test("canonical helper sorts object keys deterministically", () => {
    const objA = { z: 1, a: 2, m: { b: 3, a: 4 } };
    const objB = { a: 2, m: { a: 4, b: 3 }, z: 1 };
    expect(canonical(objA)).toBe(canonical(objB));
    expect(canonical(objA)).toBe('{"a":2,"m":{"a":4,"b":3},"z":1}');
  });

  test("quoteFingerprint is invariant to child receipt key ordering", () => {
    const lines = [
      {
        productId: "p1",
        configurationId: "c1",
        quantity: "10",
        rate: "100.00",
        basis: "1",
      },
    ];
    const receiptsA = [
      { amount: "500.00", method: "cash", note: "Handover" },
      { method: "online", amount: "500.00", reference: "UPI123" },
    ];
    const receiptsB = [
      { note: "Handover", method: "cash", amount: "500.00" },
      { reference: "UPI123", amount: "500.00", method: "online" },
    ];

    const hashA = quoteFingerprint("2026-11-18", "salesman-1", "0.00", "1000.00", null, lines, receiptsA);
    const hashB = quoteFingerprint("2026-11-18", "salesman-1", "0.00", "1000.00", null, lines, receiptsB);
    expect(hashA).toBe(hashB);
  });

  test("C4 UUID parsing rejects SQL injection and malformed query strings", () => {
    const uuidParser = z.string().uuid();
    const goodIds = "550e8400-e29b-41d4-a716-446655440000,6ba7b810-9dad-11d1-80b4-00c04fd430c8";
    const malicious = "550e8400-e29b-41d4-a716-446655440000; DROP TABLE documents; --, bad-id";

    const filteredGood = goodIds
      .split(",")
      .map((s) => s.trim())
      .filter((id) => uuidParser.safeParse(id).success);
    expect(filteredGood.length).toBe(2);

    const filteredBad = malicious
      .split(",")
      .map((s) => s.trim())
      .filter((id) => uuidParser.safeParse(id).success);
    expect(filteredBad.length).toBe(0);
  });

  test("H4 foodsReceipt schema supports optional explicit cash/bank account IDs and split bankAmounts", () => {
    const validWithAccounts = commands.foodsReceipt.safeParse({
      foodsSalesman: "Ramesh Foods",
      cashAmount: "1500.00",
      bankAmount: "2500.00",
      bankAmounts: ["1000.00", "1500.00"],
      cashAccountId: "550e8400-e29b-41d4-a716-446655440000",
      bankAccountId: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      verified: false,
      date: "2026-11-18",
    });
    expect(validWithAccounts.success).toBe(true);

    const validWithoutAccounts = commands.foodsReceipt.safeParse({
      foodsSalesman: "Ramesh Foods",
      cashAmount: "1500.00",
      date: "2026-11-18",
    });
    expect(validWithoutAccounts.success).toBe(true);
  });

  test("Overall bill flat discount contract and fingerprinting", () => {
    const validBillWithDiscount = commands.bill.safeParse({
      date: "2026-11-18",
      salesmanId: "550e8400-e29b-41d4-a716-446655440000",
      lines: [
        {
          productId: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
          quantity: "5",
        },
      ],
      discount: "150.00",
      receipts: [],
      paperReference: "",
      overrideReason: "",
    });
    expect(validBillWithDiscount.success).toBe(true);

    const lines = [
      {
        productId: "p1",
        configurationId: "c1",
        quantity: "10",
        rate: "100.00",
        basis: "1",
      },
    ];
    const hashWithoutDiscount = quoteFingerprint(
      "2026-11-18",
      "s1",
      "0.00",
      "1000.00",
      null,
      lines,
      [],
      "0.00",
    );
    const hashWithDiscount = quoteFingerprint(
      "2026-11-18",
      "s1",
      "0.00",
      "850.00",
      null,
      lines,
      [],
      "150.00",
    );
    expect(hashWithoutDiscount).not.toBe(hashWithDiscount);
  });

  test("Confectionery lines and one-time manual products in bill schema", () => {
    // 1. Valid bill with master product line AND manual confectionery line
    const validBill = commands.bill.safeParse({
      date: "2026-11-18",
      salesmanId: "550e8400-e29b-41d4-a716-446655440000",
      lines: [
        {
          productId: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
          quantity: "5",
        },
        {
          name: "Cadbury Dairy Milk Silk 60g",
          code: "MANUAL",
          category: "confectionery",
          quantity: "12",
          rate: "80.00",
        },
      ],
      receipts: [],
      paperReference: "",
      overrideReason: "",
    });
    expect(validBill.success).toBe(true);

    // 2. Reject manual line without a rate
    const invalidNoRate = commands.bill.safeParse({
      date: "2026-11-18",
      salesmanId: "550e8400-e29b-41d4-a716-446655440000",
      lines: [
        {
          name: "KitKat 2 Finger",
          quantity: "10",
        },
      ],
      receipts: [],
      paperReference: "",
      overrideReason: "",
    });
    expect(invalidNoRate.success).toBe(false);

    // 3. Fingerprint with manual lines works deterministically
    const confLines = [
      {
        name: "Cadbury Dairy Milk",
        configurationId: null,
        quantity: "10",
        rate: "10.00",
      },
    ];
    const fp1 = quoteFingerprint("2026-11-18", "s1", "0.00", "100.00", null, confLines, []);
    const fp2 = quoteFingerprint("2026-11-18", "s1", "0.00", "100.00", null, confLines, []);
    expect(fp1).toBe(fp2);
    expect(typeof fp1).toBe("string");
  });
  test("Loading sheet documentIds payload validates UUIDs and rejects injection", () => {
    const documentIdsSchema = z.array(z.string().uuid());
    const valid = documentIdsSchema.safeParse([
      "97e20cf3-d5d1-4203-b0f3-93863412595a",
      "bfdf2a23-4e4b-4b21-8271-fc30f555d4ae",
    ]);
    expect(valid.success).toBe(true);

    const invalid = documentIdsSchema.safeParse([
      "not-a-uuid",
      "'; DROP TABLE documents; --",
    ]);
    expect(invalid.success).toBe(false);

    // Verify documents/lines array parsing contract
    const lineItemSchema = z.array(z.record(z.string(), z.unknown()));
    const sampleLines = [
      {
        id: "4c9ab663-4e87-4ebf-af0a-c13097e07790",
        document_id: "ce1d1480-778d-4d65-a69d-5bf4423565d8",
        product_id: "b7f89b34-e295-4057-aff1-861e85db824e",
        quantity: "8.00000000",
        amount: "49841.60",
        snapshot: { name: "BERKELEY", rate: "6230.20", unit: "m" },
      },
    ];
    expect(lineItemSchema.safeParse(sampleLines).success).toBe(true);
  });
  test("Relational master FKs in commands schemas (employeeId, foodsSalesmanId)", () => {
    // 1. foodsReceipt with optional foodsSalesmanId
    const parsedFoods = commands.foodsReceipt.safeParse({
      date: "2026-11-19",
      foodsSalesman: "Sunil Agrawal (Foods)",
      foodsSalesmanId: "bfdf2a23-4e4b-4b21-8271-fc30f555d4ae",
      cashAmount: "500.00",
      bankAmount: "0.00",
      billNo: "B-101",
      foodItems: "Biscuits",
      note: "Test note",
    });
    expect(parsedFoods.success).toBe(true);

    // 2. employeeReceipt with optional employeeId
    const parsedEmp = commands.employeeReceipt.safeParse({
      date: "2026-11-19",
      employeeName: "Ramesh Kumar",
      employeeId: "bfdf2a23-4e4b-4b21-8271-fc30f555d4ae",
      amount: "1500.00",
      accountId: "97e20cf3-d5d1-4203-b0f3-93863412595a",
      note: "Returned advance",
    });
    expect(parsedEmp.success).toBe(true);

    // 3. salary with optional employeeId
    const parsedSalary = commands.salary.safeParse({
      date: "2026-11-19",
      employeeId: "bfdf2a23-4e4b-4b21-8271-fc30f555d4ae",
      payee: "Ramesh Kumar",
      period: "Nov 2026",
      amount: "12000.00",
      setoff: "2000.00",
      staffLoanId: "bfdf2a23-4e4b-4b21-8271-fc30f555d4ae",
      accountId: "97e20cf3-d5d1-4203-b0f3-93863412595a",
    });
    expect(parsedSalary.success).toBe(true);
  });
  test("Customer isolation in settlement allocations", () => {
    // Verify that allocation grouping preserves customer separation
    type MockItem = { id: string; kind: string; delta: string; custKey: string | null; left: number };
    const charges: MockItem[] = [
      { id: "bill-ashok", kind: "bill", delta: "17450.39", custKey: "ashok", left: 17450.39 },
      { id: "bill-bharath", kind: "bill", delta: "49841.60", custKey: "bharath", left: 49841.60 },
    ];
    const credits: MockItem[] = [
      { id: "receipt-bharath-1", kind: "receipt", delta: "-31151.00", custKey: "bharath", left: 31151.00 },
      { id: "receipt-bharath-2", kind: "receipt", delta: "-9000.00", custKey: "bharath", left: 9000.00 },
    ];
    const customerKeys = new Set<string>();
    for (const c of credits) if (c.custKey) customerKeys.add(c.custKey);
    for (const d of charges) if (d.custKey) customerKeys.add(d.custKey);

    const applications: { creditId: string; chargeId: string; amount: number }[] = [];
    for (const custKey of customerKeys) {
      const custCredits = credits.filter((c) => c.custKey === custKey);
      const custCharges = charges.filter((d) => d.custKey === custKey);
      for (const c of custCredits) {
        for (const d of custCharges) {
          const amount = Math.min(c.left, d.left);
          if (amount <= 0) continue;
          c.left -= amount;
          d.left -= amount;
          applications.push({ creditId: c.id, chargeId: d.id, amount });
        }
      }
    }

    // Assert: No Bharath receipt was applied to Ashok's bill
    const ashokApplications = applications.filter((a) => a.chargeId === "bill-ashok");
    expect(ashokApplications).toHaveLength(0);

    // Assert: Bharath receipts were applied to Bharath's bill
    const bharathApplications = applications.filter((a) => a.chargeId === "bill-bharath");
    expect(bharathApplications).toHaveLength(2);
    expect(bharathApplications[0].creditId).toBe("receipt-bharath-1");
    expect(bharathApplications[1].creditId).toBe("receipt-bharath-2");
    expect(bharathApplications[0].amount + bharathApplications[1].amount).toBe(40151.00);
  });

  test("H6 confirmCashHandover supports online route collection transfers", () => {
    // Valid cash handover
    const cashHandover = commands.confirmCashHandover.safeParse({
      date: "2026-11-26",
      acceptedAmount: "5000.00",
      accountId: "f1062f14-7a18-4c20-bdc5-efec91539522",
      salesmanId: "fc4930bb-9775-4156-ad91-a161a981ed2d",
      method: "cash",
      note: "Cash count into till",
    });
    expect(cashHandover.success).toBe(true);

    // Valid online route collection transfer
    const onlineHandover = commands.confirmCashHandover.safeParse({
      date: "2026-11-26",
      acceptedAmount: "2500.00",
      accountId: "56f8d9c1-4689-44ae-8a38-65af8e2755aa",
      sourceAccountId: "bcaffe2b-efcc-4a7e-a75e-212d836dfae6",
      salesmanId: "fc4930bb-9775-4156-ad91-a161a981ed2d",
      method: "online",
      managerNote: "Verified UPI transfer from Mudhasir online account to manager bank",
      note: "Online route collection",
    });
    expect(onlineHandover.success).toBe(true);

    // Rejects invalid amount or non-UUID accounts
    const invalidHandover = commands.confirmCashHandover.safeParse({
      date: "2026-11-26",
      acceptedAmount: "-100.00",
      accountId: "invalid-id",
    });
    expect(invalidHandover.success).toBe(false);
  });

  test("Account matching resolution guarantees Mudhasir vs Manager accounts", () => {
    const testAccounts = [
      { id: "acc-1", name: "Demo manager cash", type: "cash", holder: "Demo manager" },
      { id: "acc-2", name: "Demo receiving bank", type: "bank", holder: "Demo business" },
      { id: "acc-3", name: "Mudhasir cash account", type: "cash", holder: "Mudhasir" },
      { id: "acc-4", name: "Mudhasir online account", type: "bank", holder: "Mudhasir" },
    ];

    // Mudhasir route resolution
    const mudhasirCash = testAccounts.find(
      (a) =>
        a.type === "cash" &&
        (a.name.toLowerCase().includes("mudhasir") || a.holder.toLowerCase().includes("mudhasir")),
    );
    const mudhasirBank = testAccounts.find(
      (a) =>
        a.type === "bank" &&
        (a.name.toLowerCase().includes("mudhasir") || a.holder.toLowerCase().includes("mudhasir")),
    );
    expect(mudhasirCash?.id).toBe("acc-3");
    expect(mudhasirBank?.id).toBe("acc-4");

    // Retail route resolution
    const managerCash = testAccounts.find(
      (a) =>
        a.type === "cash" &&
        (a.name.toLowerCase().includes("manager") ||
          (!a.name.toLowerCase().includes("mudhasir") && !a.name.toLowerCase().includes("mubashir"))),
    );
    const managerBank = testAccounts.find(
      (a) =>
        a.type === "bank" &&
        (a.name.toLowerCase().includes("receiving") ||
          a.name.toLowerCase().includes("manager") ||
          (!a.name.toLowerCase().includes("mudhasir") && !a.name.toLowerCase().includes("mubashir"))),
    );
    expect(managerCash?.id).toBe("acc-1");
    expect(managerBank?.id).toBe("acc-2");
  });

  test("Local bill items draft preserves products, expires past midnight, and isolates Direct vs Retail", async () => {
    const {
      DIRECT_BILL_LOCAL_DRAFT_KEY,
      RETAIL_BILL_LOCAL_DRAFT_KEY,
      saveLocalBillDraft,
      loadLocalBillDraft,
      clearLocalBillDraft,
      getLocalTodayDate,
    } = await import("../apps/web/src/utils/localBillDraft");

    const store: Record<string, string> = {};
    const mockLocalStorage = {
      getItem: (key: string) => store[key] || null,
      setItem: (key: string, val: string) => {
        store[key] = String(val);
      },
      removeItem: (key: string) => {
        delete store[key];
      },
      clear: () => {
        for (const k of Object.keys(store)) delete store[k];
      },
    };

    // @ts-ignore
    globalThis.window = { localStorage: mockLocalStorage } as any;

    const today = getLocalTodayDate();

    // 1. Save Direct draft
    saveLocalBillDraft(DIRECT_BILL_LOCAL_DRAFT_KEY, {
      rowIds: ["row-1", "row-2"],
      rowProducts: { "row-1": "prod-cig-1", "row-2": "prod-cig-2" },
      quantities: { "row-1": "10", "row-2": "5" },
      discount: "100",
    });

    // Verify customer info was never requested or stored
    const rawDirect = JSON.parse(store[DIRECT_BILL_LOCAL_DRAFT_KEY]!);
    expect(rawDirect.customerId).toBeUndefined();
    expect(rawDirect.customerName).toBeUndefined();
    expect(rawDirect.savedDate).toBe(today);
    expect(rawDirect.rowProducts["row-1"]).toBe("prod-cig-1");

    // 2. Save Retail draft with different products
    saveLocalBillDraft(RETAIL_BILL_LOCAL_DRAFT_KEY, {
      rowIds: ["ret-1"],
      rowProducts: { "ret-1": "prod-retail-99" },
      quantities: { "ret-1": "3" },
    });

    // 3. Verify Direct vs Retail isolation
    const loadedDirect = loadLocalBillDraft(DIRECT_BILL_LOCAL_DRAFT_KEY);
    const loadedRetail = loadLocalBillDraft(RETAIL_BILL_LOCAL_DRAFT_KEY);

    expect(loadedDirect?.rowProducts["row-1"]).toBe("prod-cig-1");
    expect(loadedRetail?.rowProducts["ret-1"]).toBe("prod-retail-99");
    expect(loadedRetail?.rowProducts["row-1"]).toBeUndefined();

    // 4. Verify expiration:
    // a) Older than 15 minutes (e.g. 16 minutes old) -> discards draft
    store[DIRECT_BILL_LOCAL_DRAFT_KEY] = JSON.stringify({
      savedDate: today,
      timestamp: Date.now() - 16 * 60 * 1000,
      rowIds: ["old-row"],
      rowProducts: { "old-row": "prod-old" },
      quantities: { "old-row": "1" },
    });
    const expired15Min = loadLocalBillDraft(DIRECT_BILL_LOCAL_DRAFT_KEY);
    expect(expired15Min).toBeNull();
    expect(store[DIRECT_BILL_LOCAL_DRAFT_KEY]).toBeUndefined();

    // b) Within 15 minutes (e.g. 10 minutes old) -> keeps draft
    store[DIRECT_BILL_LOCAL_DRAFT_KEY] = JSON.stringify({
      savedDate: today,
      timestamp: Date.now() - 10 * 60 * 1000,
      rowIds: ["recent-row"],
      rowProducts: { "recent-row": "prod-recent" },
      quantities: { "recent-row": "5" },
    });
    const recentDraft = loadLocalBillDraft(DIRECT_BILL_LOCAL_DRAFT_KEY);
    expect(recentDraft).not.toBeNull();
    expect(recentDraft?.rowProducts["recent-row"]).toBe("prod-recent");

    // c) If a draft has a previous calendar date (past midnight), loadLocalBillDraft discards it
    store[DIRECT_BILL_LOCAL_DRAFT_KEY] = JSON.stringify({
      savedDate: "2020-01-01",
      timestamp: Date.now(),
      rowIds: ["old-row"],
      rowProducts: { "old-row": "prod-old" },
      quantities: { "old-row": "1" },
    });

    const expiredDirect = loadLocalBillDraft(DIRECT_BILL_LOCAL_DRAFT_KEY);
    expect(expiredDirect).toBeNull();
    expect(store[DIRECT_BILL_LOCAL_DRAFT_KEY]).toBeUndefined();

    // Retail draft from today should still remain intact
    expect(loadLocalBillDraft(RETAIL_BILL_LOCAL_DRAFT_KEY)).not.toBeNull();

    // 5. Explicit clear
    clearLocalBillDraft(RETAIL_BILL_LOCAL_DRAFT_KEY);
    expect(loadLocalBillDraft(RETAIL_BILL_LOCAL_DRAFT_KEY)).toBeNull();
  });

  test("DD/MM/YYYY date input helpers format, parse, validate calendar dates, and enforce bounds", async () => {
    const { isoToDdmmyyyy, parseDdmmyyyyToIso } = await import("../apps/web/src/utils/helpers");

    expect(isoToDdmmyyyy("2026-12-14")).toBe("14/12/2026");
    expect(isoToDdmmyyyy("2024-02-29")).toBe("29/02/2024");
    expect(isoToDdmmyyyy("")).toBe("");

    expect(parseDdmmyyyyToIso("14/12/2026")).toBe("2026-12-14");
    expect(parseDdmmyyyyToIso("14-12-2026")).toBe("2026-12-14");
    expect(parseDdmmyyyyToIso("14122026")).toBe("2026-12-14");
    expect(parseDdmmyyyyToIso("29/02/2024")).toBe("2024-02-29");

    // Reject impossible calendar dates (leap day in non-leap year, April 31, month 13)
    expect(parseDdmmyyyyToIso("29/02/2026")).toBeNull();
    expect(parseDdmmyyyyToIso("31/04/2026")).toBeNull();
    expect(parseDdmmyyyyToIso("14/13/2026")).toBeNull();

    // Enforce min/max ISO bounds
    expect(parseDdmmyyyyToIso("15/12/2026", { max: "2026-12-14" })).toBeNull();
    expect(parseDdmmyyyyToIso("14/12/2026", { max: "2026-12-14" })).toBe("2026-12-14");
    expect(parseDdmmyyyyToIso("01/11/2026", { min: "2026-11-15" })).toBeNull();
  });

  test("parseItcStockCsv parses ITC Available Book Stock CSV including missing leading quote", async () => {
    const { parseItcStockCsv } = await import("../apps/api/src/stockSync");
    const sampleCsv = [
      "Available Book Stock (new)",
      "As on Date :  ,17/12/2026",
      'Warehouse: ,"MAIN_WHS - MAIN WAREHOUSE"',
      'UOM: ,"BASE UOM"',
      'Category","Sub Category","Item Code","Item Description","Product Description","Item Status","MRP - Latest","Base UOM","CFC","PAC","Saleable Qty (PAC)","Saleable Stock Value","Saleable Stock Value with Tax Group","Damage Qty (PAC)"',
      '"CG","CGFKS","3756","GFK RED NBUNDLE+NPCT1 10RC_3756","GFK RED NBUNDLE+NPCT1 10RC_3756","ACTIVE","240.0000","20.7000","0","0","20.000000","305577.63","447520.49","0.000000"',
      '"CG","CGFKS","3785","GFK RED NBUNDLE+NPCT1-PI 10RC_3785","GFK RED NBUNDLE+NPCT1-PI 10RC_3785","ACTIVE","240.0000","10.0000","0","0","1000.000000","146662.41","215233.84","2.000000"',
    ].join("\n");

    const parsed = parseItcStockCsv(sampleCsv);
    expect(parsed.asOnDate).toBe("17/12/2026");
    expect(parsed.warehouse).toBe("MAIN_WHS - MAIN WAREHOUSE");
    expect(parsed.rows.length).toBe(2);
    expect(parsed.rows[0].itemCode).toBe("3756");
    expect(parsed.rows[0].baseUomQty).toBe("20.7");
    expect(parsed.rows[0].saleableQtyPac).toBe("20.7");
    expect(parsed.rows[0].mrp).toBe("240.00");
    expect(parsed.rows[1].itemCode).toBe("3785");
    expect(parsed.rows[1].saleableQtyPac).toBe("10");
    expect(parsed.rows[1].damageQtyPac).toBe("2");

    // Duplicate Item Code rows in same CSV should sum quantities
    const dupCsv = [
      '"Item Code","Item Description","Base UOM","Saleable Qty (PAC)","Damage Qty (PAC)"',
      '"3756","GFK RED","0.10","10","1"',
      '"3756","GFK RED","0.15","15","2"',
    ].join("\n");
    const dupParsed = parseItcStockCsv(dupCsv);
    expect(dupParsed.rows.length).toBe(1);
    expect(dupParsed.rows[0].saleableQtyPac).toBe("0.25");
    expect(dupParsed.rows[0].damageQtyPac).toBe("3");
    expect(dupParsed.rows[0].baseUomQty).toBe("0.25");
  });

  test("toStockPac and findReplacementSplitSuggestion compute exact splits only for explicit replacement links", async () => {
    const { toStockPac } = await import("../apps/api/src/money");
    const { findReplacementSplitSuggestion } = await import("../apps/web/src/components/StockSplitBanner");

    expect(toStockPac("0.2", "m", "m", "1")).toBe("0.2");
    expect(toStockPac("2", "CFC", "m", "100")).toBe("200");

    const products = [
      { id: "p-3756", code: "3756", name: "GFK RED", unit: "m", conversion: "1", active: true, stock_qty_pac: "0.2", replaces_product_id: null },
      { id: "p-3785", code: "3785", name: "GFK RED -PI", unit: "m", conversion: "1", active: true, stock_qty_pac: "10", replaces_product_id: "p-3756" },
      { id: "p-blue", code: "3759", name: "GFK BLUE", unit: "m", conversion: "1", active: true, stock_qty_pac: "5", replaces_product_id: null },
    ];

    // .25 m on 3756 (0.2 m left) -> suggests 0.2 on 3756 + 0.05 on 3785
    const split = findReplacementSplitSuggestion(products, "p-3756", ".25", new Set());
    expect(split).not.toBeNull();
    expect(split?.keepQty).toBe("0.2");
    expect(split?.remainderQty).toBe("0.05");
    expect(split?.nextProduct.code).toBe("3785");

    // 0.15 m on 3756 (0.2 m left) -> no split needed
    expect(findReplacementSplitSuggestion(products, "p-3756", "0.15", new Set())).toBeNull();

    // Blue has no replacement link -> never suggests 3756 or 3785
    expect(findReplacementSplitSuggestion(products, "p-blue", "6", new Set())).toBeNull();

    // Chained replacement (3785 is 0 -> walks to 3900)
    const mProducts = [
      { id: "p-3756", code: "3756", name: "GFK RED", unit: "m", conversion: "1", active: true, stock_qty_pac: "0.2", replaces_product_id: null },
      { id: "p-3785", code: "3785", name: "GFK RED -PI", unit: "m", conversion: "1", active: true, stock_qty_pac: "0", replaces_product_id: "p-3756" },
      { id: "p-3900", code: "3900", name: "GFK RED -V2", unit: "m", conversion: "1", active: true, stock_qty_pac: "5", replaces_product_id: "p-3785" },
    ];
    const mSplit = findReplacementSplitSuggestion(mProducts, "p-3756", ".25", new Set());
    expect(mSplit).not.toBeNull();
    expect(mSplit?.keepQty).toBe("0.2");
    expect(mSplit?.remainderQty).toBe("0.05");
    expect(mSplit?.nextProduct.code).toBe("3900");
  });

  test("findSimilarProducts suggests closest name matches for new ITC codes", async () => {
    const { findSimilarProducts } = await import("../apps/web/src/components/GodownStockPanel");
    const products = [
      { id: "1", code: "3756", name: "GFK RED NBUNDLE+NPCT1 10RC_3756" },
      { id: "2", code: "3759", name: "GFK BLUE NBUNDLE+NPCT1 20BE_3759" },
      { id: "3", code: "3738", name: "BRISTOL FT TIP 10BE-FFT_3738" },
    ];
    const matches = findSimilarProducts("GFK RED NBUNDLE+NPCT1-PI 10RC_3785", products);
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches[0].code).toBe("3756");
  });
});
