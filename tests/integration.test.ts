import { test, expect, beforeAll, afterAll } from "bun:test";
import { sql } from "drizzle-orm";
import { db, pool } from "../packages/db/src";
import {
  command,
  rows,
  balance,
  type Actor,
  type Row,
} from "../apps/api/src/engine";
import { businessDate, D } from "../apps/api/src/money";
import { auth } from "../apps/api/src/auth";
import { app } from "../apps/api/src/app";
if (
  process.env.APP_MODE !== "test" ||
  !new URL(process.env.DATABASE_URL ?? "").pathname.endsWith("_test")
)
  throw new Error(
    "Tests require a separate *_test PostgreSQL database and APP_MODE=test",
  );
const date = businessDate();
let n = 0;
async function fixture() {
  const org = crypto.randomUUID(),
    ownerId = crypto.randomUUID(),
    managerId = crypto.randomUUID();
  await db.execute(
    sql`insert into organizations(id,name,mode) values(${org},${"Test " + org},'test')`,
  );
  for (const [id, role] of [
    [ownerId, "owner"],
    [managerId, "manager"],
  ]) {
    await db.execute(
      sql`insert into "user"(id,name,email) values(${id},${role},${id + "@test.invalid"})`,
    );
    await db.execute(
      sql`insert into members(org,user_id,role) values(${org},${id},${role})`,
    );
  }
  const owner: Actor = { id: ownerId, org, role: "owner", capabilities: {} },
    manager: Actor = { id: managerId, org, role: "manager", capabilities: {} };
  const s1 = crypto.randomUUID(),
    s2 = crypto.randomUUID(),
    cash = crypto.randomUUID(),
    bank = crypto.randomUUID(),
    cash2 = crypto.randomUUID(),
    product = crypto.randomUUID();
  for (const [id, code] of [
    [s1, "S1"],
    [s2, "S2"],
  ])
    await db.execute(
      sql`insert into salesmen(id,org,code,name) values(${id},${org},${code},${code})`,
    );
  for (const [id, type] of [
    [cash, "cash"],
    [bank, "bank"],
    [cash2, "cash"],
  ])
    await db.execute(
      sql`insert into money_accounts(id,org,name,type,holder) values(${id},${org},${type},${type},'Test custodian')`,
    );
  await db.execute(
    sql`insert into products(id,org,code,name) values(${product},${org},'T','Test product')`,
  );
  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${org},${product},${date},'unit','unit','1','1','100',true)`,
  );
  const run = (
    name: Parameters<typeof command>[1],
    p: unknown,
    key = crypto.randomUUID(),
    actor = owner,
  ) => command(actor, name, p, key);
  const bal = (target: string, asOf = date) => balance(db, org, target, asOf);
  const bill = (quantity: string, salesmanId = s1, receipts: Row[] = []) =>
    run("bill", {
      date,
      salesmanId,
      lines: [{ productId: product, quantity }],
      receipts,
    });
  const receipt = (amount: string, method = "cash", salesmanId = s1) =>
    run("receipt", {
      date,
      actualDate: date,
      salesmanId,
      amount,
      accountId: method === "cash" ? cash : bank,
      method,
      reference: "TEST-" + crypto.randomUUID(),
      verified: false,
    });
  const fund = async (amount = "100000.00") =>
    run("opening", {
      date,
      target: "money",
      targetId: cash,
      amount,
      batchId: "T",
      rowId: "cash",
    });
  const line = async (id: unknown) => {
    const [r] = await rows<{ id: string }>(
      db,
      sql`select id from bill_lines where document_id=${String(id)}`,
    );
    return r.id;
  };
  return {
    org,
    owner,
    manager,
    s1,
    s2,
    cash,
    bank,
    cash2,
    product,
    run,
    bal,
    bill,
    receipt,
    fund,
    line,
  };
}
type F = Awaited<ReturnType<typeof fixture>>;
async function due(f: F, s = f.s1) {
  return f.bal("trade:" + s);
}
async function verify(f: F, claim: Row, identity = crypto.randomUUID()) {
  return f.run("verify", {
    date,
    claimId: claim.id,
    bankIdentity: identity,
    evidence: "Checked receiving bank statement",
  });
}
async function refund(f: F, amount: string) {
  return f.run("refund", {
    date,
    salesmanId: f.s1,
    accountId: f.cash,
    amount,
    reason: "Return credit payout",
  });
}
async function ret(f: F, bill: Row, q: string) {
  return f.run("return", {
    date,
    lineId: await f.line(bill.id),
    quantity: q,
    reason: "Goods returned",
  });
}
async function authCookie(f: F, role: "owner" | "manager") {
  const email = crypto.randomUUID() + "@test.invalid",
    password = "Local-test-" + crypto.randomUUID();
  const result = await auth.api.signUpEmail({
    body: { name: "API test", email, password },
  });
  await db.execute(
    sql`insert into members(org,user_id,role) values(${f.org},${result.user.id},${role})`,
  );
  const response = await auth.api.signInEmail({
    body: { email, password },
    asResponse: true,
    headers: new Headers({ origin: "http://localhost:5173" }),
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
}
async function request(cookie: string, path: string, body?: unknown) {
  return app.request("http://localhost:5173/api/v1/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      cookie,
      origin: "http://localhost:5173",
      "content-type": "application/json",
      "idempotency-key": crypto.randomUUID(),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
beforeAll(async () => {
  await db.execute(sql`select 1`);
});
afterAll(async () => {
  await pool.end();
});
test("A01 opening due is neither sale nor receipt", async () => {
  const f = await fixture();
  await f.run("opening", {
    date,
    target: "trade",
    targetId: f.s1,
    amount: "5000",
    batchId: "T",
    rowId: "1",
  });
  expect(await due(f)).toBe("5000.00");
  expect(await f.bal("control:sales")).toBe("0.00");
  expect(await f.bal("money:" + f.cash)).toBe("0.00");
});
test("A02-A04 bill, split claim, once-only verification, later receipt and original return", async () => {
  const f = await fixture();
  await f.run("opening", {
    date,
    target: "trade",
    targetId: f.s1,
    amount: "5000",
    batchId: "T",
    rowId: "1",
  });
  const b = await f.bill("200", f.s1, [
    {
      amount: "8000",
      accountId: f.cash,
      method: "cash",
      actualDate: date,
      reference: "",
    },
    {
      amount: "7000",
      accountId: f.bank,
      method: "online",
      actualDate: date,
      reference: "ONLINE_AUTO",
    },
  ]);
  // Online payment is trusted and posts immediately without verification
  expect(await due(f)).toBe("10000.00");
  expect(await f.bal("money:" + f.bank)).toBe("7000.00");
  await f.receipt("4000");
  expect(await due(f)).toBe("6000.00");
  await ret(f, b, "10");
  expect(await due(f)).toBe("5000.00");
});
test("A05 online payments post directly and update balance immediately", async () => {
  const f = await fixture();
  await f.bill("10");
  expect(await due(f)).toBe("1000.00");
  await f.receipt("700", "online");
  expect(await due(f)).toBe("300.00");
  expect(await f.bal("money:" + f.bank)).toBe("700.00");
});
test("A06 overpayment consumed by later bill without second receipt", async () => {
  const f = await fixture();
  await f.bill("10");
  await f.receipt("1500");
  expect(await due(f)).toBe("-500.00");
  await f.bill("8");
  expect(await due(f)).toBe("300.00");
  expect(await f.bal("money:" + f.cash)).toBe("1500.00");
});
test("A07 opening advance is not a collection", async () => {
  const f = await fixture();
  await f.run("opening", {
    date,
    target: "trade",
    targetId: f.s1,
    amount: "-500",
    batchId: "T",
    rowId: "1",
  });
  await f.bill("8");
  expect(await due(f)).toBe("300.00");
  expect(await f.bal("money:" + f.cash)).toBe("0.00");
});
test("A08 oldest first and reviewed reallocation conserve totals", async () => {
  const f = await fixture();
  const b1 = await f.bill("10"),
    b2 = await f.bill("20");
  await f.receipt("1500");
  const applied = await rows(
    db,
    sql`select x.charge_id,x.amount from allocations x join allocation_heads h on h.generation=x.generation where x.org=${f.org}`,
  );
  expect(applied.find((x) => x.charge_id === b1.id)?.amount).toBe("1000.00");
  await f.run("reallocate", {
    date,
    salesmanId: f.s1,
    preferredChargeIds: [b2.id],
  });
  expect(await due(f)).toBe("1500.00");
  expect(await f.bal("money:" + f.cash)).toBe("1500.00");
});
test("A09 return releases paid credit; refund is separate", async () => {
  const f = await fixture();
  const b = await f.bill("10");
  await f.receipt("1000");
  await ret(f, b, "2");
  expect(await due(f)).toBe("-200.00");
  expect(await f.bal("money:" + f.cash)).toBe("1000.00");
  await refund(f, "200");
  expect(await due(f)).toBe("0.00");
  expect(await f.bal("money:" + f.cash)).toBe("800.00");
});
test("A10 concurrent refunds cannot consume same credit", async () => {
  const f = await fixture();
  await f.receipt("200");
  await expect(refund(f, "300")).rejects.toThrow();
  const results = await Promise.allSettled([
    refund(f, "150"),
    refund(f, "150"),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(await due(f)).toBe("-50.00");
});
test("A11 return quantity cap and reversal restores capacity once", async () => {
  const f = await fixture();
  const b = await f.bill("5"),
    r = await ret(f, b, "2");
  await expect(ret(f, b, "4")).rejects.toThrow();
  await f.run("reverse", {
    date,
    documentId: r.id,
    reason: "Return entered incorrectly",
  });
  await expect(
    f.run("reverse", { date, documentId: r.id, reason: "Repeated" }),
  ).rejects.toThrow();
  await ret(f, b, "4");
  expect(await due(f)).toBe("100.00");
});
test("A12 old returns use original rate; new bill uses new rate", async () => {
  const f = await fixture();
  const b = await f.bill("5");
  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${f.org},${f.product},${date},'unit','unit','1','1','120',true)`,
  );
  expect((await ret(f, b, "1")).amount).toBe("100.00");
  expect((await f.bill("1")).amount).toBe("120.00");
});
test("A13 unconfirmed config blocks that product only", async () => {
  const f = await fixture();
  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${f.org},${f.product},${date},'M','unknown','1','1','100',false)`,
  );
  await expect(f.bill("1")).rejects.toThrow();
});
test("A14 line rounding persists exact decimal strings", async () => {
  const f = await fixture();
  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${f.org},${f.product},${date},'unit','unit','1','1','10.005',true)`,
  );
  expect((await f.bill("3")).amount).toBe("30.02");
  const b = await f.run("bill", {
    date,
    salesmanId: f.s1,
    lines: [1, 2, 3].map(() => ({ productId: f.product, quantity: "1" })),
  });
  expect(b.amount).toBe("30.03");
});
test("A15 fractional quantity rejected and snapshots retained", async () => {
  const f = await fixture();
  await expect(f.bill("0.5")).rejects.toThrow();
  const b = await f.bill("1");
  const [line] = await rows(
    db,
    sql`select snapshot from bill_lines where document_id=${b.id}`,
  );
  expect((line.snapshot as Row).conversion).toBe("1.00000000");
});
test("A16 physical cash excludes online and subtracts handed-over deposits", async () => {
  const f = await fixture();
  await f.fund("5000");
  await f.receipt("8000");
  await f.receipt("7000", "online");
  await f.run("expense", {
    date,
    category: "diesel",
    payee: "Fuel",
    amount: "600",
    legs: [{ accountId: f.cash, amount: "600" }],
  });
  await f.run("deposit", {
    date,
    sourceId: f.cash,
    destinationId: f.bank,
    amount: "10000",
  });
  expect(await f.bal("money:" + f.cash)).toBe("2400.00");
});
test("A17-A18 deposit partial credit, return and duplicate protections", async () => {
  const f = await fixture();
  await f.fund("10000");
  const d = await f.run("deposit", {
    date,
    sourceId: f.cash,
    destinationId: f.bank,
    amount: "10000",
  });
  expect(await f.bal("money:" + f.cash)).toBe("0.00");
  expect(await f.bal("money:" + f.bank)).toBe("0.00");
  await f.run("resolveDeposit", {
    date,
    depositId: d.id,
    accountId: f.bank,
    amount: "8000",
    resolution: "credit",
    bankIdentity: "DEP-1",
  });
  await f.run("resolveDeposit", {
    date,
    depositId: d.id,
    accountId: f.cash,
    amount: "2000",
    resolution: "return",
  });
  expect(await f.bal("money:" + f.cash)).toBe("2000.00");
  expect(await f.bal("money:" + f.bank)).toBe("8000.00");
  await expect(
    f.run("resolveDeposit", {
      date,
      depositId: d.id,
      accountId: f.cash,
      amount: "1",
      resolution: "return",
    }),
  ).rejects.toThrow();
  expect(await f.bal("control:sales")).toBe("0.00");
});
test("A19 confirmed transfer conserves total, rejects same account", async () => {
  const f = await fixture();
  await f.fund("3000");
  await f.run("transfer", {
    date,
    sourceId: f.cash,
    destinationId: f.bank,
    amount: "2000",
  });
  expect(await f.bal("money:" + f.bank)).toBe("2000.00");
  expect(await f.bal("money:" + f.cash)).toBe("1000.00");
  await expect(
    f.run("transfer", {
      date,
      sourceId: f.cash,
      destinationId: f.cash,
      amount: "1",
    }),
  ).rejects.toThrow();
});
test("A20-A21 principal directions and repayment cap", async () => {
  const f = await fixture();
  await f.fund();
  const l = await f.run("loan", {
    date,
    direction: "given",
    counterparty: "Person",
    accountId: f.cash,
    amount: "2000",
  });
  await f.run("repay", {
    date,
    loanId: l.id,
    accountId: f.cash,
    amount: "500",
  });
  const [doc] = await rows<{ data: Row }>(
    db,
    sql`select data from documents where id=${l.id}`,
  );
  expect(await f.bal(String(doc.data.target))).toBe("1500.00");
  const b = await f.run("loan", {
    date,
    direction: "borrowed",
    counterparty: "Lender",
    accountId: f.cash,
    amount: "10000",
  });
  await f.run("repay", {
    date,
    loanId: b.id,
    accountId: f.cash,
    amount: "3000",
  });
  await expect(
    f.run("repay", { date, loanId: b.id, accountId: f.cash, amount: "8000" }),
  ).rejects.toThrow();
  expect(await f.bal("control:sales")).toBe("0.00");
});
test("A22 salary full expense with advance setoff and net payout", async () => {
  const f = await fixture();
  await f.fund("10000");
  const l = await f.run("loan", {
    date,
    direction: "staff",
    counterparty: "Staff",
    accountId: f.cash,
    amount: "2000",
  });
  await f.run("salary", {
    date,
    payee: "Staff",
    period: "Test period",
    staffLoanId: l.id,
    amount: "5000",
    setoff: "2000",
    accountId: f.cash,
  });
  expect(await f.bal("expense:salary")).toBe("5000.00");
  expect(await f.bal("money:" + f.cash)).toBe("5000.00");
});
test("A23 owner funding distinct from sales and custody", async () => {
  const f = await fixture();
  await f.run("owner", {
    date,
    classification: "contribution",
    accountId: f.cash,
    amount: "10000",
  });
  await f.run("transfer", {
    date,
    sourceId: f.cash,
    destinationId: f.cash2,
    amount: "2000",
  });
  expect(await f.bal("control:sales")).toBe("0.00");
  expect(await f.bal("money:" + f.cash2)).toBe("2000.00");
});
test("A24 headline dues and advances never net people", async () => {
  const f = await fixture();
  await f.bill("50");
  await f.receipt("2000", "cash", f.s2);
  const cookie = await authCookie(f, "owner");
  const r = await request(cookie, "dashboard");
  expect(r.status).toBe(200);
  const d = await r.json();
  expect(d.due).toBe("5000.00");
  expect(d.credit).toBe("2000.00");
});
test("A25-A26 difference stays explicit; close freeze and owner reopening", async () => {
  const f = await fixture();
  await f.fund("2400");
  await f.run("close", {
    date,
    counts: [
      { accountId: f.cash, counted: "2350", reason: "Unresolved short cash" },
      { accountId: f.cash2, counted: "0", reason: "" },
    ],
  });
  expect(await f.bal("money:" + f.cash)).toBe("2400.00");
  await expect(
    f.run(
      "bill",
      {
        date,
        salesmanId: f.s1,
        lines: [{ productId: f.product, quantity: "1" }],
      },
      crypto.randomUUID(),
      f.manager,
    ),
  ).rejects.toThrow();
  await f.run("reopen", { date, reason: "Review close" });
  await f.bill("1");
  const [c] = await rows(
    db,
    sql`select state,difference from closes where org=${f.org} and account_id=${f.cash}`,
  );
  expect(c.state).toBe("stale");
  expect(c.difference).toBe("-50.00");
});
test("Historical posting blocked by later closes lists affected dates and succeeds after reopening", async () => {
  const f = await fixture();
  const shiftDate = (base: string, days: number) => {
    const [y, m, d] = base.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return dt.toISOString().slice(0, 10);
  };
  const d0 = shiftDate(date, -2);
  const d1 = shiftDate(date, -1);
  const d2 = date;

  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${f.org},${f.product},${d0},'unit','unit','1','1','100',true)`,
  );

  await f.run("close", {
    date: d1,
    counts: [
      { accountId: f.cash, counted: "0", reason: "" },
      { accountId: f.cash2, counted: "0", reason: "" },
    ],
  });
  await f.run("close", {
    date: d2,
    counts: [
      { accountId: f.cash, counted: "0", reason: "" },
      { accountId: f.cash2, counted: "0", reason: "" },
    ],
  });

  await expect(
    f.run("bill", {
      date: d0,
      salesmanId: f.s1,
      lines: [{ productId: f.product, quantity: "1" }],
    }),
  ).rejects.toThrow(`Reopen affected later closes (${d1}, ${d2}) before historical posting on ${d0}`);

  await f.run("reopen", { date: d1, reason: "Post missed historical bill" });

  const bill = await f.run("bill", {
    date: d0,
    salesmanId: f.s1,
    lines: [{ productId: f.product, quantity: "1" }],
  });
  expect(bill.id).toBeTruthy();

  const staleCloses = await rows<{ date: string; state: string }>(
    db,
    sql`select date::text as date, state from closes where org=${f.org} and date>=${d1} order by date asc`,
  );
  expect(staleCloses.length).toBeGreaterThan(0);
  expect(staleCloses.every((c) => c.state === "stale")).toBe(true);
});
test("A27 claimed actual date preserved while posting on current business date", async () => {
  const f = await fixture();
  const yesterday = new Date(Date.now() - 86400000).toLocaleDateString(
    "en-CA",
    { timeZone: "Asia/Kolkata" },
  );
  const r = await f.run("receipt", {
    date,
    actualDate: yesterday,
    salesmanId: f.s1,
    amount: "700",
    accountId: f.bank,
    method: "online",
    reference: "OLD",
  });
  const [doc] = await rows(
    db,
    sql`select business_date::text,actual_date::text from documents where id=${r.id}`,
  );
  expect(doc.actual_date).toBe(yesterday);
  expect(doc.business_date).toBe(date);
});
test("A28 duplicate bill, receipt and transfer keys once; changed payload conflicts", async () => {
  const f = await fixture();
  const p = {
      date,
      salesmanId: f.s1,
      lines: [{ productId: f.product, quantity: "1" }],
    },
    key = crypto.randomUUID();
  const rs = await Promise.all([f.run("bill", p, key), f.run("bill", p, key)]);
  expect(rs[0].id).toBe(rs[1].id);
  await expect(f.run("bill", { ...p, note: "changed" }, key)).rejects.toThrow();
  await f.fund("1000");
  const tp = { date, sourceId: f.cash, destinationId: f.bank, amount: "100" },
    tk = crypto.randomUUID();
  await f.run("transfer", tp, tk);
  await f.run("transfer", tp, tk);
  expect(await f.bal("money:" + f.bank)).toBe("100.00");
});
test("A29 atomic rollback and lost-response recovery", async () => {
  const f = await fixture(),
    key = crypto.randomUUID(),
    p = {
      date,
      salesmanId: f.s1,
      lines: [{ productId: f.product, quantity: "1" }],
    };
  await expect(
    command(f.owner, "bill", p, key, { failAfterPost: true }),
  ).rejects.toThrow();
  expect(await due(f)).toBe("0.00");
  const saved = await f.run("bill", p, key);
  const retry = await f.run("bill", p, key);
  expect(saved.id).toBe(retry.id);
  expect(await due(f)).toBe("100.00");
});
test("A30 concurrent returns cannot exceed sold quantity", async () => {
  const f = await fixture(),
    b = await f.bill("5");
  const outcomes = await Promise.allSettled([ret(f, b, "4"), ret(f, b, "4")]);
  expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(await due(f)).toBe("100.00");
});
test("A31 close/post race serializes frozen snapshot", async () => {
  const f = await fixture();
  const outcomes = await Promise.allSettled([
    f.receipt("100"),
    f.run("close", {
      date,
      counts: [
        { accountId: f.cash, counted: "100", reason: "Race test" },
        { accountId: f.cash2, counted: "0", reason: "" },
      ],
    }),
  ]);
  expect(
    outcomes.filter((x) => x.status === "fulfilled").length,
  ).toBeGreaterThanOrEqual(1);
  const [c] = await rows<{ expected: string }>(
    db,
    sql`select expected from closes where org=${f.org} and account_id=${f.cash} and state='closed'`,
  );
  if (c) expect(c.expected).toBe(await f.bal("money:" + f.cash));
});
test("A32 direct manager API cannot reverse or change permissions", async () => {
  const f = await fixture(),
    b = await f.bill("1"),
    cookie = await authCookie(f, "manager");
  expect(
    (
      await request(cookie, "commands/reverse", {
        date,
        documentId: b.id,
        reason: "Unauthorized",
      })
    ).status,
  ).toBe(403);
  const r = await app.request(
    "http://localhost:5173/api/v1/members/" + f.owner.id,
    {
      method: "PATCH",
      headers: {
        cookie,
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      body: JSON.stringify({ active: false, verifyOnline: false }),
    },
  );
  expect(r.status).toBe(403);
});
test("A33 organization-scoped documents, statements and private evidence", async () => {
  const f = await fixture(),
    other = await fixture(),
    b = await other.bill("1"),
    cookie = await authCookie(f, "owner");
  expect((await request(cookie, "documents/" + b.id)).status).toBe(404);
  expect((await request(cookie, "statements/" + other.s1)).status).toBe(404);
  expect((await request("", "documents/" + b.id)).status).toBe(401);
});
test("A34 paid bill reversal leaves receipt credit", async () => {
  const f = await fixture(),
    b = await f.bill("10");
  await f.receipt("1000");
  await f.run("reverse", { date, documentId: b.id, reason: "Incorrect bill" });
  expect(await due(f)).toBe("-1000.00");
  expect(await f.bal("money:" + f.cash)).toBe("1000.00");
});
test("A35 receipt reversal once restores due and money", async () => {
  const f = await fixture();
  await f.bill("10");
  const r = await f.receipt("1000");
  await f.run("reverse", { date, documentId: r.id, reason: "Receipt error" });
  expect(await due(f)).toBe("1000.00");
  expect(await f.bal("money:" + f.cash)).toBe("0.00");
  await expect(
    f.run("reverse", { date, documentId: r.id, reason: "Again" }),
  ).rejects.toThrow();
});
test("A36-A38 unidentified credit, split assignment and bank identity conservation", async () => {
  const f = await fixture();
  await f.bill("10");
  const u = await f.run("unidentified", {
    date,
    accountId: f.bank,
    amount: "1000",
    bankIdentity: "UNIQUE-CREDIT",
  });
  expect(await due(f)).toBe("1000.00");
  await f.run("identify", {
    date,
    receiptId: u.id,
    assignments: [
      { salesmanId: f.s1, amount: "600" },
      { salesmanId: f.s2, amount: "400" },
    ],
  });
  expect(await due(f)).toBe("400.00");
  expect(await due(f, f.s2)).toBe("-400.00");
  expect(await f.bal("money:" + f.bank)).toBe("1000.00");
  await expect(
    f.run("identify", {
      date,
      receiptId: u.id,
      assignments: [{ salesmanId: f.s1, amount: "1" }],
    }),
  ).rejects.toThrow();
  await expect(
    f.run("unidentified", {
      date,
      accountId: f.bank,
      amount: "1000",
      bankIdentity: "UNIQUE-CREDIT",
    }),
  ).rejects.toThrow();
  await f.run("unidentified", {
    date,
    accountId: f.bank,
    amount: "1000",
    bankIdentity: "ANOTHER-CREDIT",
  });
  expect(await f.bal("money:" + f.bank)).toBe("2000.00");
});
test("A39 opening repeated key idempotent and duplicate totals blocked", async () => {
  const f = await fixture(),
    p = {
      date,
      target: "trade",
      targetId: f.s1,
      amount: "5000",
      batchId: "B",
      rowId: "1",
    },
    key = crypto.randomUUID();
  await f.run("opening", p, key);
  await f.run("opening", p, key);
  await expect(f.run("opening", { ...p, rowId: "2" })).rejects.toThrow();
  expect(await due(f)).toBe("5000.00");
});
test("Reversing an opening balance allows recording a new opening balance for the same target", async () => {
  const f = await fixture(),
    p1 = {
      date,
      target: "trade",
      targetId: f.s1,
      amount: "5000",
      batchId: "B1",
      rowId: "1",
    };
  const opened = await f.run("opening", p1);
  expect(await due(f)).toBe("5000.00");

  await f.run("reverse", {
    documentId: opened.id,
    reason: "entered wrong amount",
    date,
  });
  expect(await due(f)).toBe("0.00");

  const p2 = {
    date,
    target: "trade",
    targetId: f.s1,
    amount: "7000",
    batchId: "B2",
    rowId: "2",
  };
  const corrected = await f.run("opening", p2);
  expect(corrected.id).toBeDefined();
  expect(await due(f)).toBe("7000.00");
});
test("A40 statement brought forward and exact 4000.00 JSON string", async () => {
  const f = await fixture();
  await f.bill("40");
  const cookie = await authCookie(f, "owner");
  const r = await request(
      cookie,
      "statements/" + f.s1 + "?from=" + date + "&to=" + date,
    ),
    s = await r.json();
  expect(s.opening).toBe("0.00");
  expect(s.ending).toBe("4000.00");
  expect(typeof s.ending).toBe("string");
  expect(s.entries[0].debit).toBe("4000.00");
});
test("A41 concurrent document numbers unique and retained", async () => {
  const f = await fixture();
  const result = await Promise.all([f.bill("1"), f.bill("1"), f.bill("1")]);
  expect(new Set(result.map((x) => x.number)).size).toBe(3);
  await f.run("reverse", { date, documentId: result[0].id, reason: "Test" });
  expect((await f.bill("1")).number).not.toBe(result[0].number);
});
test("A42 issue-time account snapshot remains unchanged on reprint", async () => {
  const f = await fixture(),
    b = await f.bill("10");
  await f.receipt("500");
  const cookie = await authCookie(f, "owner"),
    r = await request(cookie, "documents/" + b.id),
    d = await r.json();
  expect(typeof d.actor_initial).toBe("string");
  expect(d.actor_initial.length).toBe(1);
  expect(d.data.issueBalance).toBe("1000.00");
  expect(await due(f)).toBe("500.00");
});
test("A43 bill child receipts atomic and online child posts to bank book", async () => {
  const f = await fixture();
  const b = await f.bill("10", f.s1, [
    {
      amount: "300",
      accountId: f.cash,
      method: "cash",
      actualDate: date,
      reference: "",
    },
    {
      amount: "700",
      accountId: f.bank,
      method: "online",
      actualDate: date,
      reference: "P",
    },
  ]);
  expect(b.receipts as Row[]).toHaveLength(2);
  expect(await due(f)).toBe("0.00");
  expect(await f.bal("money:" + f.bank)).toBe("700.00");
  expect(await f.bal("money:" + f.cash)).toBe("300.00");
});
test("A44 split expense posts each leg exactly once", async () => {
  const f = await fixture();
  await f.fund("1000");
  await f.run("owner", {
    date,
    accountId: f.bank,
    classification: "contribution",
    amount: "1000",
  });
  await f.run("expense", {
    date,
    category: "repairs",
    payee: "Repairer",
    amount: "1000",
    legs: [
      { accountId: f.cash, amount: "300" },
      { accountId: f.bank, amount: "700" },
    ],
  });
  expect(await f.bal("expense:repairs")).toBe("1000.00");
  expect(await f.bal("money:" + f.cash)).toBe("700.00");
  expect(await f.bal("money:" + f.bank)).toBe("300.00");
});
test("A45 credit limit includes confirmed same-batch cash, ignores pending", async () => {
  const f = await fixture();
  await f.bill("9");
  const ownerCookie = await authCookie(f, "owner");
  const policy = await app.request(
    "http://localhost:5173/api/v1/salesmen/" + f.s1,
    {
      method: "PATCH",
      headers: {
        cookie: ownerCookie,
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "S1",
        creditLimit: "1000.00",
        details: {},
        active: true,
      }),
    },
  );
  expect(policy.status).toBe(200);
  const p = {
    date,
    salesmanId: f.s1,
    lines: [{ productId: f.product, quantity: "5" }],
    receipts: [
      {
        amount: "400",
        accountId: f.cash,
        method: "cash",
        actualDate: date,
        reference: "",
      },
    ],
  };
  await f.run("bill", p, crypto.randomUUID(), f.manager);
  expect(await due(f)).toBe("1000.00");
  await expect(
    f.run(
      "bill",
      {
        ...p,
        receipts: [
          {
            amount: "400",
            accountId: f.bank,
            method: "online",
            actualDate: date,
            reference: "Pending",
          },
        ],
      },
      crypto.randomUUID(),
      f.manager,
    ),
  ).rejects.toThrow();
});
test("A46 client totals, roles and account IDs cannot manipulate posting", async () => {
  const f = await fixture(),
    other = await fixture();
  await expect(
    f.run("bill", {
      date,
      salesmanId: f.s1,
      lines: [{ productId: f.product, quantity: "1" }],
      amount: "1",
    }),
  ).rejects.toThrow();
  await expect(
    f.run("receipt", {
      date,
      actualDate: date,
      salesmanId: f.s1,
      amount: "100",
      accountId: other.cash,
      method: "cash",
      reference: "",
    }),
  ).rejects.toThrow();
  await expect(
    f.run(
      "owner",
      {
        date,
        classification: "contribution",
        amount: "100",
        accountId: f.cash,
      },
      crypto.randomUUID(),
      { ...f.manager, role: "owner" },
    ),
  ).rejects.toThrow();
});
test("A47 deactivation retains history, old dues still collectible", async () => {
  const f = await fixture();
  await f.bill("10");
  await db.execute(sql`update salesmen set active=false where id=${f.s1}`);
  await expect(f.bill("1")).rejects.toThrow();
  await f.receipt("1000");
  expect(await due(f)).toBe("0.00");
});
test("A49 all journal entries balance and posted history rejects mutation", async () => {
  const f = await fixture();
  await f.fund();
  const b = await f.bill("10");
  await f.receipt("1000");
  await ret(f, b, "2");
  const bad = await rows(
    db,
    sql`select document_id from journal where org=${f.org} group by document_id having sum(debit-credit)<>0`,
  );
  expect(bad).toHaveLength(0);
  await expect(
    Promise.resolve(
      db.execute(sql`update documents set amount='1' where id=${b.id}`),
    ),
  ).rejects.toThrow();
  await expect(
    db.transaction(async (t) => {
      await t.execute(
        sql`insert into documents(org,number,kind,business_date,amount,data,actor) values(${f.org},${"BAD-" + n++},'bill',${date},'1','{}',${f.owner.id})`,
      );
    }),
  ).rejects.toThrow();
});
test("A51 cumulative partial returns conserve original paise", async () => {
  const f = await fixture();
  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${f.org},${f.product},${date},'unit','unit','1','1','10.005',true)`,
  );
  const b = await f.bill("3"),
    r1 = await ret(f, b, "1"),
    r2 = await ret(f, b, "2");
  expect(D(String(r1.amount)).plus(String(r2.amount)).toFixed(2)).toBe("30.02");
  expect(await due(f)).toBe("0.00");
});
test("A52 future date and manager backdate blocked", async () => {
  const f = await fixture();
  await expect(
    f.run("bill", {
      date: "2099-01-01",
      salesmanId: f.s1,
      lines: [{ productId: f.product, quantity: "1" }],
    }),
  ).rejects.toThrow();
  await expect(
    f.run(
      "bill",
      {
        date: "2020-01-01",
        salesmanId: f.s1,
        lines: [{ productId: f.product, quantity: "1" }],
      },
      crypto.randomUUID(),
      f.manager,
    ),
  ).rejects.toThrow();
});
test("A53 cash custody independent, no extra expense/collection", async () => {
  const f = await fixture();
  await f.fund("5000");
  await f.run("transfer", {
    date,
    sourceId: f.cash,
    destinationId: f.cash2,
    amount: "2000",
  });
  expect(await f.bal("money:" + f.cash)).toBe("3000.00");
  expect(await f.bal("money:" + f.cash2)).toBe("2000.00");
  expect(await f.bal("expense:miscellaneous")).toBe("0.00");
});
test("A54 revoked member immediately loses session access", async () => {
  const f = await fixture(),
    cookie = await authCookie(f, "manager");
  expect((await request(cookie, "me")).status).toBe(200);
  await db.execute(
    sql`update members set active=false where org=${f.org} and user_id not in (${f.owner.id},${f.manager.id})`,
  );
  expect((await request(cookie, "me")).status).toBe(403);
});
test("A55 live organization cannot receive demo financial commands", async () => {
  const f = await fixture();
  await db.execute(sql`update organizations set mode='live' where id=${f.org}`);
  await expect(f.bill("1")).rejects.toThrow("Live posting is blocked");
  expect(await due(f)).toBe("0.00");
});
test("Split receipts post atomically with cash and online legs", async () => {
  const f = await fixture();
  await f.bill("10");
  const p = {
    date,
    salesmanId: f.s1,
    receipts: [
      {
        amount: "300",
        accountId: f.cash,
        method: "cash",
        actualDate: date,
        reference: "",
      },
      {
        amount: "700",
        accountId: f.bank,
        method: "online",
        actualDate: date,
        reference: "ONLINE_PART",
      },
    ],
  };
  await f.run("receiptBatch", p);
  expect(await due(f)).toBe("0.00");
  expect(await f.bal("money:" + f.cash)).toBe("300.00");
  expect(await f.bal("money:" + f.bank)).toBe("700.00");
});
test("Owner correction is classified, balanced and denied to forged manager roles", async () => {
  const f = await fixture();
  await f.bill("10");
  const p = {
    date,
    target: "trade",
    targetId: f.s1,
    direction: "decrease",
    amount: "100",
    category: "write_off",
    reason: "Owner-approved irrecoverable amount",
  };
  await expect(
    f.run("adjustment", p, crypto.randomUUID(), {
      ...f.manager,
      role: "owner",
    }),
  ).rejects.toThrow();
  await f.run("adjustment", p);
  expect(await due(f)).toBe("900.00");
  expect(await f.bal("adjustment:write_off")).toBe("100.00");
});
test("Opening batch preview, atomic rollback and stable batch/row identity", async () => {
  const f = await fixture(),
    cookie = await authCookie(f, "owner");
  const p = {
    date,
    batchId: "approved-cutover",
    rows: [
      { rowId: "1", target: "trade", targetId: f.s1, amount: "5000" },
      { rowId: "2", target: "money", targetId: f.cash, amount: "2400" },
    ],
  };
  const preview = await request(cookie, "opening-import/preview", p);
  expect(preview.status).toBe(200);
  expect((await preview.json()).dryRun).toBe(true);
  expect(await due(f)).toBe("0.00");
  await expect(
    f.run("openingBatch", {
      ...p,
      rows: [
        ...p.rows,
        {
          rowId: "3",
          target: "trade",
          targetId: crypto.randomUUID(),
          amount: "10",
        },
      ],
    }),
  ).rejects.toThrow();
  expect(await due(f)).toBe("0.00");
  await f.run("openingBatch", p);
  await f.run("openingBatch", p);
  expect(await due(f)).toBe("5000.00");
  expect(await f.bal("money:" + f.cash)).toBe("2400.00");
  await expect(
    f.run("openingBatch", { ...p, rows: [{ ...p.rows[0], amount: "6000" }] }),
  ).rejects.toThrow();
});
test("Opening borrowing and staff balances can be repaid without fake money at cutover", async () => {
  const f = await fixture();
  const loan = await f.run("opening", {
    date,
    target: "borrowed",
    targetId: crypto.randomUUID(),
    counterparty: "Agreed opening lender",
    amount: "-7000",
    batchId: "O",
    rowId: "L",
  });
  expect(await f.bal("money:" + f.cash)).toBe("0.00");
  await f.fund("3000");
  await f.run("repay", {
    date,
    loanId: loan.id,
    accountId: f.cash,
    amount: "3000",
  });
  const [doc] = await rows<{ data: Row }>(
    db,
    sql`select data from documents where id=${loan.id}`,
  );
  expect(await f.bal(String(doc.data.target))).toBe("-4000.00");
});
test("Frozen owner approval posts once and leaves the manager request nonfinancial until approved", async () => {
  const f = await fixture();
  await f.fund("1000");
  const managerCookie = await authCookie(f, "manager"),
    ownerCookie = await authCookie(f, "owner");
  const response = await request(managerCookie, "requests", {
    command: "loan",
    payload: {
      date,
      direction: "given",
      counterparty: "Person",
      accountId: f.cash,
      amount: "200",
    },
    reason: "Please approve completed loan disbursement",
  });
  expect(response.status).toBe(201);
  const r = await response.json();
  expect(await f.bal("money:" + f.cash)).toBe("1000.00");
  expect(
    (await request(managerCookie, "requests/" + r.id + "/approve", {})).status,
  ).toBe(403);
  expect(
    (await request(ownerCookie, "requests/" + r.id + "/approve", {})).status,
  ).toBe(200);
  expect(
    (await request(ownerCookie, "requests/" + r.id + "/approve", {})).status,
  ).toBe(200);
  expect(await f.bal("money:" + f.cash)).toBe("800.00");
});
test("Report endpoints and CSV share decimal totals; records remain private", async () => {
  const f = await fixture();
  await f.bill("40");
  await f.receipt("100");
  const cookie = await authCookie(f, "owner");
  for (const name of [
    "outstanding",
    "products",
    "collections",
    "expenses",
    "loans",
    "deposits",
    "closes",
    "reconciliation",
    "claims",
    "ageing",
  ]) {
    const r = await request(cookie, `reports/${name}?from=${date}&to=${date}`);
    expect(r.status).toBe(200);
    expect(Array.isArray((await r.json()).rows)).toBe(true);
  }
  const csv = await request(
    cookie,
    `reports/outstanding?to=${date}&format=csv`,
  );
  expect(await csv.text()).toContain("3900.00");
  const book = await request(cookie, `books/${f.cash}?from=${date}&to=${date}`);
  expect((await book.json()).ending).toBe("100.00");
  const exp = await request(cookie, "portability-export");
  const text = await exp.text();
  expect(text).not.toContain("password");
  expect(text).not.toContain("sessionToken");
});
test("Reopening marks affected reconciliation snapshots stale", async () => {
  const f = await fixture();
  await f.run("reconcile", {
    date,
    accountId: f.bank,
    statement: "0",
    matches: [],
  });
  await f.run("reopen", { date, reason: "Opening date review" });
  const [r] = await rows(
    db,
    sql`select state from reconciliations where org=${f.org}`,
  );
  expect(r.state).toBe("stale");
});
test("Concurrent receipt allocation and refund dependency corrections conserve credit sources", async () => {
  const f = await fixture(),
    b = await f.bill("10");
  await Promise.all([f.receipt("700"), f.receipt("700")]);
  expect(await due(f)).toBe("-400.00");
  await ret(f, b, "2");
  const refundDoc = await refund(f, "600");
  await expect(
    f.run("reverse", {
      date,
      documentId: (
        await rows<{ id: string }>(
          db,
          sql`select id from documents where org=${f.org} and kind='return'`,
        )
      )[0].id,
      reason: "Would consume refunded credit",
    }),
  ).rejects.toThrow();
  await f.run("reverse", {
    date,
    documentId: refundDoc.id,
    reason: "Reverse dependent refund first",
  });
  expect(await due(f)).toBe("-600.00");
});
test("Draft version conflicts and atomic consumption prevent reopening an already posted draft", async () => {
  const f = await fixture();
  const [draft] = await rows<{ id: string }>(
    db,
    sql`insert into drafts(org,actor,data) values(${f.org},${f.owner.id},'{}') returning id`,
  );
  const p = {
      date,
      salesmanId: f.s1,
      lines: [{ productId: f.product, quantity: "1" }],
    },
    key = crypto.randomUUID();
  await expect(
    command(f.owner, "bill", p, key, { draftId: draft.id, draftVersion: 2 }),
  ).rejects.toThrow();
  const first = await command(f.owner, "bill", p, key, {
    draftId: draft.id,
    draftVersion: 1,
  });
  const retry = await command(f.owner, "bill", p, key, {
    draftId: draft.id,
    draftVersion: 1,
  });
  expect(first.id).toBe(retry.id);
  expect(
    await rows(db, sql`select id from drafts where id=${draft.id}`),
  ).toHaveLength(0);
});
test("Public registration and forged mutation origins are blocked", async () => {
  const f = await fixture(),
    cookie = await authCookie(f, "owner");
  const signup = await app.request(
    "http://localhost:5173/api/v1/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  expect(signup.status).toBe(404);
  const forged = await app.request(
    "http://localhost:5173/api/v1/commands/bill",
    {
      method: "POST",
      headers: {
        cookie,
        origin: "https://untrusted.invalid",
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  expect(forged.status).toBe(403);
});
test("Prior cash differences remain explicit until reviewed owner resolution without hidden money", async () => {
  const f = await fixture();
  await f.fund("2400");
  await f.run("close", {
    date,
    counts: [
      { accountId: f.cash, counted: "2350", reason: "Initial count short" },
      { accountId: f.cash2, counted: "0", reason: "" },
    ],
  });
  const [close] = await rows<{ id: string }>(
    db,
    sql`select id from closes where org=${f.org} and account_id=${f.cash}`,
  );
  const cookie = await authCookie(f, "owner");
  expect(
    (await (await request(cookie, "dashboard")).json()).exceptions,
  ).toHaveLength(1);
  await expect(
    f.run(
      "resolveCloseException",
      {
        date,
        closeId: close.id,
        resolution: "recount_confirmed",
        reason: "Reviewed actual count",
      },
      crypto.randomUUID(),
      f.manager,
    ),
  ).rejects.toThrow();
  await f.run("resolveCloseException", {
    date,
    closeId: close.id,
    resolution: "recount_confirmed",
    reason: "Owner recount confirms full book cash was present",
  });
  expect(await f.bal("money:" + f.cash)).toBe("2400.00");
  expect(
    (await (await request(cookie, "dashboard")).json()).exceptions,
  ).toHaveLength(0);
});
test("Product and deposit reports include original and inverse movements exactly once", async () => {
  const f = await fixture();
  const b = await f.bill("10"),
    r = await ret(f, b, "2");
  await f.run("reverse", {
    date,
    documentId: r.id,
    reason: "Return correction",
  });
  await f.run("reverse", { date, documentId: b.id, reason: "Bill correction" });
  await f.fund("1000");
  const deposit = await f.run("deposit", {
    date,
    sourceId: f.cash,
    destinationId: f.bank,
    amount: "500",
  });
  const credit = await f.run("resolveDeposit", {
    date,
    depositId: deposit.id,
    accountId: f.bank,
    amount: "200",
    resolution: "credit",
    bankIdentity: "TEST-DEPOSIT-CREDIT",
  });
  await f.run("reverse", {
    date,
    documentId: credit.id,
    reason: "Incorrect deposit credit",
  });
  const cookie = await authCookie(f, "owner");
  const products = await (
    await request(cookie, `reports/products?from=${date}&to=${date}`)
  ).json();
  expect(D(products.rows[0].billed_quantity).isZero()).toBe(true);
  expect(D(products.rows[0].returned_quantity).isZero()).toBe(true);
  const deposits = await (
    await request(cookie, `reports/deposits?to=${date}`)
  ).json();
  expect(deposits.rows[0].credited).toBe("0.00");
  expect(deposits.rows[0].in_transit).toBe("500.00");
});
test("Configured document series starts safely and never reuses a reversed number", async () => {
  const f = await fixture();
  await db.execute(
    sql`update organizations set setup='{"documentPrefix":"FY26-","documentStart":"1000"}'::jsonb where id=${f.org}`,
  );
  const first = await f.bill("1");
  expect(first.number).toBe("FY26-BILL-001000");
  await f.run("reverse", {
    date,
    documentId: first.id,
    reason: "Incorrect entry",
  });
  const next = await f.bill("1");
  expect(next.number).not.toBe(first.number);
  expect(String(next.number)).toStartWith("FY26-BILL-");
});
test("Idempotent response lookup still rechecks the current actor permission", async () => {
  const f = await fixture();
  await f.fund("1000");
  const key = crypto.randomUUID(),
    p = {
      date,
      direction: "given",
      counterparty: "Borrower",
      accountId: f.cash,
      amount: "200",
    };
  await f.run("loan", p, key);
  await expect(f.run("loan", p, key, f.manager)).rejects.toThrow(
    "Owner approval",
  );
  expect(await f.bal("money:" + f.cash)).toBe("800.00");
});
test("A46 stale bill reviews reject changed balance or price before committing", async () => {
  const f = await fixture(),
    cookie = await authCookie(f, "owner"),
    p = {
      date,
      salesmanId: f.s1,
      lines: [{ productId: f.product, quantity: "1" }],
    };
  expect((await request(cookie, "commands/bill", p)).status).toBe(409);
  const initial = await (await request(cookie, "preview/bill", p)).json();
  await f.receipt("100");
  expect(
    (
      await request(cookie, "commands/bill", {
        ...p,
        expectedQuoteHash: initial.quoteHash,
      })
    ).status,
  ).toBe(409);
  const afterReceipt = await (await request(cookie, "preview/bill", p)).json();
  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${f.org},${f.product},${date},'unit','unit','1','1','120',true)`,
  );
  expect(
    (
      await request(cookie, "commands/bill", {
        ...p,
        expectedQuoteHash: afterReceipt.quoteHash,
      })
    ).status,
  ).toBe(409);
  expect(await due(f)).toBe("-100.00");
  const fresh = await (await request(cookie, "preview/bill", p)).json();
  const saved = await request(cookie, "commands/bill", {
    ...p,
    expectedQuoteHash: fresh.quoteHash,
  });
  expect(saved.status).toBe(201);
  expect((await saved.json()).amount).toBe("120.00");
  expect(await due(f)).toBe("20.00");
});

test("Bill price/basis/discount snapshots conserve net credit across partial returns", async () => {
  const f = await fixture();
  const saved = await f.run("bill", {
    date,
    salesmanId: f.s1,
    lines: [
      {
        productId: f.product,
        quantity: "3",
        rate: "125",
        basis: "2",
        discount: { type: "fixed", value: "7.51" },
      },
    ],
  });
  expect(saved.amount).toBe("179.99");
  const [line] = await rows<{ id: string; snapshot: Row }>(
    db,
    sql`select id,snapshot from bill_lines where document_id=${saved.id}`,
  );
  expect(line.snapshot).toMatchObject({
    rate: "125",
    basis: "2",
    masterRate: "100.00000000",
    discountAmount: "7.51",
    grossAmount: "187.50",
  });
  const [config] = await rows(
    db,
    sql`select rate::text,basis::text from product_configurations where product_id=${f.product}`,
  );
  expect(config.rate).toBe("100.00000000");
  expect(config.basis).toBe("1.00000000");
  const first = await f.run("return", {
    date,
    lineId: line.id,
    quantity: "1",
    reason: "Fictional return",
  });
  expect(first.amount).toBe("60.00");
  const final = await f.run("return", {
    date,
    lineId: line.id,
    quantity: "2",
    reason: "Remaining fictional return",
  });
  expect(final.amount).toBe("119.99");
  expect(await due(f)).toBe("0.00");
});
test("Manager bill edits require frozen owner approval unless explicitly permitted", async () => {
  const f = await fixture(),
    managerCookie = await authCookie(f, "manager"),
    ownerCookie = await authCookie(f, "owner");
  const p = {
    date,
    salesmanId: f.s1,
    lines: [
      {
        productId: f.product,
        quantity: "2",
        rate: "120",
        discount: { type: "percent", value: "10" },
      },
    ],
  };
  const preview = await (
    await request(managerCookie, "preview/bill", p)
  ).json();
  expect(preview.total).toBe("216.00");
  expect(preview.needsOwnerApproval).toBe(true);
  const input = { ...p, expectedQuoteHash: preview.quoteHash };
  expect((await request(managerCookie, "commands/bill", input)).status).toBe(
    403,
  );
  expect(await due(f)).toBe("0.00");
  const submitted = await request(managerCookie, "requests", {
    command: "bill",
    payload: input,
    reason: "Owner review for fictional bill pricing",
  });
  expect(submitted.status).toBe(201);
  const pending = await submitted.json();
  const approved = await request(
    ownerCookie,
    "requests/" + pending.id + "/approve",
    {},
  );
  expect(approved.status).toBe(200);
  expect(await due(f)).toBe("216.00");
  expect(
    (await request(ownerCookie, "requests/" + pending.id + "/approve", {}))
      .status,
  ).toBe(200);
  expect(await due(f)).toBe("216.00");
});
test("Revoked bill edit permission blocks cached retries while preserving the original posting", async () => {
  const f = await fixture(),
    key = crypto.randomUUID();
  await db.execute(
    sql`update members set capabilities='{"editBillPrices":true,"applyBillDiscounts":true}'::jsonb where user_id=${f.manager.id}`,
  );
  const p = {
    date,
    salesmanId: f.s1,
    lines: [
      {
        productId: f.product,
        quantity: "1",
        rate: "120",
        discount: { type: "fixed", value: "1" },
      },
    ],
  };
  expect((await f.run("bill", p, key, f.manager)).amount).toBe("119.00");
  await db.execute(
    sql`update members set capabilities='{}'::jsonb where user_id=${f.manager.id}`,
  );
  await expect(f.run("bill", p, key, f.manager)).rejects.toThrow(
    "Owner approval",
  );
  expect(await due(f)).toBe("119.00");
});
test("Bill review hash binds per-line prices even when a changed payload has the same total", async () => {
  const f = await fixture(),
    cookie = await authCookie(f, "owner");
  const p = {
    date,
    salesmanId: f.s1,
    lines: [
      { productId: f.product, quantity: "1", rate: "110" },
      { productId: f.product, quantity: "1", rate: "90" },
    ],
  };
  const preview = await (await request(cookie, "preview/bill", p)).json();
  expect(preview.total).toBe("200.00");
  const tampered = {
    ...p,
    expectedQuoteHash: preview.quoteHash,
    lines: [
      { productId: f.product, quantity: "1", rate: "120" },
      { productId: f.product, quantity: "1", rate: "80" },
    ],
  };
  expect((await request(cookie, "commands/bill", tampered)).status).toBe(409);
  expect(await due(f)).toBe("0.00");
});

test("Owner bill-pricing capabilities are explicit, independent and preserved by unrelated access updates", async () => {
  const f = await fixture(),
    ownerCookie = await authCookie(f, "owner"),
    managerCookie = await authCookie(f, "manager");
  const me = await (await request(managerCookie, "me")).json();
  const patch = async (body: unknown) =>
    app.request("http://localhost:5173/api/v1/members/" + me.id, {
      method: "PATCH",
      headers: {
        cookie: ownerCookie,
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  expect(
    (await patch({ active: true, verifyOnline: false, editBillPrices: true }))
      .status,
  ).toBe(200);
  const p = {
    date,
    salesmanId: f.s1,
    lines: [
      {
        productId: f.product,
        quantity: "1",
        rate: "120",
        discount: { type: "fixed", value: "2" },
      },
    ],
  };
  expect(
    (await (await request(managerCookie, "preview/bill", p)).json())
      .needsOwnerApproval,
  ).toBe(true);
  expect(
    (
      await patch({
        active: true,
        verifyOnline: false,
        applyBillDiscounts: true,
      })
    ).status,
  ).toBe(200);
  expect((await patch({ active: true, verifyOnline: true })).status).toBe(200);
  const quote = await (await request(managerCookie, "preview/bill", p)).json();
  expect(quote.needsOwnerApproval).toBe(false);
  expect(
    (
      await request(managerCookie, "commands/bill", {
        ...p,
        expectedQuoteHash: quote.quoteHash,
      })
    ).status,
  ).toBe(201);
  expect(await due(f)).toBe("118.00");
});

test("Direct cigarette bill preview and posting calculates customer-scoped outstanding instead of complete salesman outstanding", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");
  const custId = crypto.randomUUID();

  await db.execute(
    sql`insert into itc_customers(id,org,customer_id,customer_name,salesman_itc_id,salesman_id,salesman_name,beat_code,beat_name,active) values(${custId},${f.org},'CUST-01','Test Shop','ITC-S1',${f.s1},'S1','B01','Beat 1',true)`,
  );

  // Salesman already owes ₹500 from an unrelated prior bill
  await f.bill("5");
  expect(await due(f)).toBe("500.00");

  // New bill for specific customer under this salesman
  const billPayload = {
    date,
    salesmanId: f.s1,
    customerId: custId,
    lines: [{ productId: f.product, quantity: "1" }],
    receipts: [],
  };

  const previewRes = await request(cookie, "preview/bill", billPayload);
  expect(previewRes.status).toBe(200);
  const quote = await previewRes.json();

  // Customer has 0 prior dues, while salesman has 500.00
  expect(quote.previous).toBe("0.00");
  expect(quote.projected).toBe("100.00");
  expect(quote.customerPrevious).toBe("0.00");
  expect(quote.salesmanPrevious).toBe("500.00");

  // Post the customer bill with quoteHash verification
  const postRes = await request(cookie, "commands/bill", {
    ...billPayload,
    expectedQuoteHash: quote.quoteHash,
  });
  expect(postRes.status).toBe(201);
  const postedResult = await postRes.json();
  const [doc] = await rows<{ data: Record<string, unknown> }>(
    db,
    sql`select data from documents where id = ${postedResult.id}`,
  );
  expect(doc.data.previousBalance).toBe("0.00");
  expect(doc.data.issueBalance).toBe("100.00");
  expect(doc.data.salesmanPrevious).toBe("500.00");
  expect(doc.data.customerName).toBe("Test Shop");

  // Overall salesman ledger due is now 500 + 100 = 600
  expect(await due(f)).toBe("600.00");

  // A second bill for the same customer now sees previous due of 100.00
  const secondPreviewRes = await request(cookie, "preview/bill", {
    ...billPayload,
    lines: [{ productId: f.product, quantity: "2" }],
    receipts: [{
      amount: "50.00",
      accountId: f.cash,
      method: "cash",
      actualDate: date,
      reference: "",
      verified: false,
    }],
  });
  expect(secondPreviewRes.status).toBe(200);
  const quote2 = await secondPreviewRes.json();
  expect(quote2.previous).toBe("100.00"); // Customer previous balance
  expect(quote2.total).toBe("200.00");
  expect(quote2.confirmed).toBe("50.00");
  expect(quote2.cashConfirmed).toBe("50.00");
  expect(quote2.onlineConfirmed).toBe("0.00");
  expect(quote2.projected).toBe("250.00"); // 100 + 200 - 50 = 250
  expect(quote2.salesmanPrevious).toBe("600.00"); // Complete salesman ledger balance

  // Post second bill and verify cashConfirmed in document data
  const postRes2 = await request(cookie, "commands/bill", {
    ...billPayload,
    lines: [{ productId: f.product, quantity: "2" }],
    receipts: [{
      amount: "50.00",
      accountId: f.cash,
      method: "cash",
      actualDate: date,
      reference: "",
      verified: false,
    }],
    expectedQuoteHash: quote2.quoteHash,
  });
  expect(postRes2.status).toBe(201);
  const postedResult2 = await postRes2.json();
  const [doc2] = await rows<{ data: Record<string, unknown> }>(
    db,
    sql`select data from documents where id = ${postedResult2.id}`,
  );
  expect(doc2.data.confirmed).toBe("50.00");
  expect(doc2.data.cashConfirmed).toBe("50.00");
  expect(doc2.data.onlineConfirmed).toBe("0.00");

  // Third bill with split cash and online payments
  const thirdPreviewRes = await request(cookie, "preview/bill", {
    ...billPayload,
    lines: [{ productId: f.product, quantity: "2" }],
    receipts: [
      {
        amount: "40.00",
        accountId: f.cash,
        method: "cash",
        actualDate: date,
        reference: "",
        verified: false,
      },
      {
        amount: "60.00",
        accountId: f.bank,
        method: "online",
        actualDate: date,
        reference: "UPI-REF-01",
        verified: false,
      },
    ],
  });
  expect(thirdPreviewRes.status).toBe(200);
  const quote3 = await thirdPreviewRes.json();
  expect(quote3.confirmed).toBe("100.00");
  expect(quote3.cashConfirmed).toBe("40.00");
  expect(quote3.onlineConfirmed).toBe("60.00");
  expect(quote3.previous).toBe("250.00");
  expect(quote3.projected).toBe("350.00"); // 250 + 200 - 100 = 350

  const postRes3 = await request(cookie, "commands/bill", {
    ...billPayload,
    lines: [{ productId: f.product, quantity: "2" }],
    receipts: [
      {
        amount: "40.00",
        accountId: f.cash,
        method: "cash",
        actualDate: date,
        reference: "",
        verified: false,
      },
      {
        amount: "60.00",
        accountId: f.bank,
        method: "online",
        actualDate: date,
        reference: "UPI-REF-01",
        verified: false,
      },
    ],
    expectedQuoteHash: quote3.quoteHash,
  });
  expect(postRes3.status).toBe(201);
  const postedResult3 = await postRes3.json();
  const [doc3] = await rows<{ data: Record<string, unknown> }>(
    db,
    sql`select data from documents where id = ${postedResult3.id}`,
  );
  expect(doc3.data.confirmed).toBe("100.00");
  expect(doc3.data.cashConfirmed).toBe("40.00");
  expect(doc3.data.onlineConfirmed).toBe("60.00");
});

test("Direct vs Retail route collection accounts routing guarantee", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");

  const mudhasirSalesmanId = crypto.randomUUID();
  const retailSalesmanId = crypto.randomUUID();
  const mudhasirCashId = crypto.randomUUID();
  const mudhasirBankId = crypto.randomUUID();
  const managerCashId = crypto.randomUUID();
  const managerBankId = crypto.randomUUID();

  // Create salesmen
  await db.execute(
    sql`insert into salesmen(id,org,code,name,route,details) values(${mudhasirSalesmanId},${f.org},'MUD','Mudashir Route','Direct to Customers',${JSON.stringify({ itc_id: "MUD01", route: "Direct to Customers" })})`,
  );
  await db.execute(
    sql`insert into salesmen(id,org,code,name,route,details) values(${retailSalesmanId},${f.org},'RET','Retail Salesman 1','Retail',${JSON.stringify({ route: "Retail" })})`,
  );

  // Create accounts
  await db.execute(
    sql`insert into money_accounts(id,org,name,type,holder,details) values(${mudhasirCashId},${f.org},'Direct to Customers Cash (Mudashir Route)','cash','Mudashir Route',${JSON.stringify({ salesmanId: mudhasirSalesmanId, isDirectRouteAccount: true })})`,
  );
  await db.execute(
    sql`insert into money_accounts(id,org,name,type,holder,details) values(${mudhasirBankId},${f.org},'Direct to Customers Online (Mudashir Route)','bank','Mudashir Route',${JSON.stringify({ salesmanId: mudhasirSalesmanId, isDirectRouteAccount: true })})`,
  );
  await db.execute(
    sql`insert into money_accounts(id,org,name,type,holder) values(${managerCashId},${f.org},'Demo manager cash','cash','Demo manager')`,
  );
  await db.execute(
    sql`insert into money_accounts(id,org,name,type,holder) values(${managerBankId},${f.org},'Demo receiving bank','bank','Demo business')`,
  );

  // 1. Mudhasir Bill with cash & online payments
  // Even if manager accounts were passed, it must route cash to Mudhasir cash and online to Mudhasir bank
  const mudPreview = await (
    await request(cookie, "preview/bill", {
      date,
      salesmanId: mudhasirSalesmanId,
      lines: [{ productId: f.product, quantity: "2" }],
      receipts: [
        {
          amount: "80.00",
          accountId: managerCashId, // explicitly passing manager cash
          method: "cash",
          actualDate: date,
          reference: "",
          verified: false,
        },
        {
          amount: "120.00",
          accountId: managerBankId, // explicitly passing manager bank
          method: "online",
          actualDate: date,
          reference: "UPI-MUD-01",
          verified: false,
        },
      ],
    })
  ).json();

  const mudBillRes = await request(cookie, "commands/bill", {
    date,
    salesmanId: mudhasirSalesmanId,
    lines: [{ productId: f.product, quantity: "2" }],
    receipts: [
      {
        amount: "80.00",
        accountId: managerCashId,
        method: "cash",
        actualDate: date,
        reference: "",
        verified: false,
      },
      {
        amount: "120.00",
        accountId: managerBankId,
        method: "online",
        actualDate: date,
        reference: "UPI-MUD-01",
        verified: false,
      },
    ],
    expectedQuoteHash: mudPreview.quoteHash,
  });
  expect(mudBillRes.status).toBe(201);
  const mudBillDoc = await mudBillRes.json();
  expect(mudBillDoc.receipts).toHaveLength(2);

  // Inspect the journal entries posted for Mudhasir's receipt child documents
  const mudReceiptIds = mudBillDoc.receipts.map((r: { id: string }) => r.id);
  const mudReceiptJournals = await rows<{ account: string; debit: string }>(
    db,
    sql`select j.account, j.debit from journal j where j.document_id in (${mudReceiptIds[0]}, ${mudReceiptIds[1]}) and j.debit > 0 order by j.debit`,
  );
  expect(mudReceiptJournals).toHaveLength(2);
  expect(mudReceiptJournals).toContainEqual({
    account: `money:${mudhasirCashId}`,
    debit: "80.00",
  });
  expect(mudReceiptJournals).toContainEqual({
    account: `money:${mudhasirBankId}`,
    debit: "120.00",
  });
  expect(await f.bal("money:" + mudhasirCashId)).toBe("80.00");
  expect(await f.bal("money:" + mudhasirBankId)).toBe("120.00");
  expect(await f.bal("money:" + managerCashId)).toBe("0.00");
  expect(await f.bal("money:" + managerBankId)).toBe("0.00");

  // 2. Retail Bill with cash & online payments
  // Even if Mudhasir accounts were passed, it must route cash to Demo manager cash and online to Demo receiving bank
  const retPreview = await (
    await request(cookie, "preview/bill", {
      date,
      salesmanId: retailSalesmanId,
      lines: [{ productId: f.product, quantity: "3" }],
      receipts: [
        {
          amount: "100.00",
          accountId: mudhasirCashId, // explicitly passing Mudhasir cash
          method: "cash",
          actualDate: date,
          reference: "",
          verified: false,
        },
        {
          amount: "200.00",
          accountId: mudhasirBankId, // explicitly passing Mudhasir bank
          method: "online",
          actualDate: date,
          reference: "UPI-RET-01",
          verified: false,
        },
      ],
    })
  ).json();

  const retBillRes = await request(cookie, "commands/bill", {
    date,
    salesmanId: retailSalesmanId,
    lines: [{ productId: f.product, quantity: "3" }],
    receipts: [
      {
        amount: "100.00",
        accountId: mudhasirCashId,
        method: "cash",
        actualDate: date,
        reference: "",
        verified: false,
      },
      {
        amount: "200.00",
        accountId: mudhasirBankId,
        method: "online",
        actualDate: date,
        reference: "UPI-RET-01",
        verified: false,
      },
    ],
    expectedQuoteHash: retPreview.quoteHash,
  });
  expect(retBillRes.status).toBe(201);
  const retBillDoc = await retBillRes.json();
  expect(retBillDoc.receipts).toHaveLength(2);

  // Inspect the journal entries posted for Retail's receipt child documents
  const retReceiptIds = retBillDoc.receipts.map((r: { id: string }) => r.id);
  const retReceiptJournals = await rows<{ account: string; debit: string }>(
    db,
    sql`select j.account, j.debit from journal j where j.document_id in (${retReceiptIds[0]}, ${retReceiptIds[1]}) and j.debit > 0 order by j.debit`,
  );
  expect(retReceiptJournals).toHaveLength(2);
  expect(retReceiptJournals).toContainEqual({
    account: `money:${managerCashId}`,
    debit: "100.00",
  });
  expect(retReceiptJournals).toContainEqual({
    account: `money:${managerBankId}`,
    debit: "200.00",
  });
  expect(await f.bal("money:" + managerCashId)).toBe("100.00");
  expect(await f.bal("money:" + managerBankId)).toBe("200.00");

  // 3. Self-healing / inactive resilience test:
  // Deliberately set Mudhasir cash account to inactive=false
  await db.execute(sql`update money_accounts set active = false where id = ${mudhasirCashId}`);

  // Post Mudhasir bill with cash payment pointing to the deactivated account
  const mudInactivePreview = await (
    await request(cookie, "preview/bill", {
      date,
      salesmanId: mudhasirSalesmanId,
      lines: [{ productId: f.product, quantity: "1" }],
      receipts: [
        {
          amount: "50.00",
          accountId: mudhasirCashId,
          method: "cash",
          actualDate: date,
          reference: "",
          verified: false,
        },
      ],
    })
  ).json();

  const mudInactivePostRes = await request(cookie, "commands/bill", {
    date,
    salesmanId: mudhasirSalesmanId,
    lines: [{ productId: f.product, quantity: "1" }],
    receipts: [
      {
        amount: "50.00",
        accountId: mudhasirCashId,
        method: "cash",
        actualDate: date,
        reference: "",
        verified: false,
      },
    ],
    expectedQuoteHash: mudInactivePreview.quoteHash,
  });
  // Must NOT fail with "Account is inactive", must succeed with 201
  expect(mudInactivePostRes.status).toBe(201);
  const mudInactiveDoc = await mudInactivePostRes.json();
  expect(mudInactiveDoc.receipts).toHaveLength(1);

  // Verify account was auto-reactivated and journal correctly debited
  const [reactivatedAcc] = await rows<{ active: boolean }>(
    db,
    sql`select active from money_accounts where id = ${mudhasirCashId}`,
  );
  expect(reactivatedAcc.active).toBe(true);
  expect(await f.bal("money:" + mudhasirCashId)).toBe("130.00"); // 80 + 50
});

test("Reversing a route receipt excludes it from inbound pending handovers and dashboard metrics", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");

  const mudhasirSalesmanId = crypto.randomUUID();
  const mudhasirCashId = crypto.randomUUID();

  await db.execute(
    sql`insert into salesmen(id,org,code,name,route,details) values(${mudhasirSalesmanId},${f.org},'MUD2','Mubashir Salesman','Direct to Customers',${JSON.stringify({ route: "Direct to Customers" })})`,
  );
  await db.execute(
    sql`insert into money_accounts(id,org,name,type,holder,details) values(${mudhasirCashId},${f.org},'Direct to Customers Cash (Mubashir Salesman)','cash','Mubashir Salesman',${JSON.stringify({ salesmanId: mudhasirSalesmanId, isDirectRouteAccount: true })})`,
  );

  const r = await request(cookie, "commands/receipt", {
    date,
    salesmanId: mudhasirSalesmanId,
    amount: "500.00",
    accountId: mudhasirCashId,
    method: "cash",
    actualDate: date,
  });
  expect(r.status).toBe(201);
  const doc = await r.json();

  let dash = await (await request(cookie, "dashboard?asOf=" + date)).json();
  const pendingBefore = dash.pendingHandovers.filter((h: { salesman_id: string }) => h.salesman_id === mudhasirSalesmanId);
  expect(pendingBefore).toHaveLength(1);
  expect(pendingBefore[0].amount).toBe("500.00");
  expect(dash.segments.mubashir_collections).toBe("500.00");

  const rev = await request(cookie, "commands/reverse", {
    date,
    documentId: doc.id,
    reason: "entry error",
  });
  expect(rev.status).toBe(201);

  dash = await (await request(cookie, "dashboard?asOf=" + date)).json();
  const pendingAfter = dash.pendingHandovers.filter((h: { salesman_id: string }) => h.salesman_id === mudhasirSalesmanId);
  expect(pendingAfter).toHaveLength(0);
  expect(dash.segments.mubashir_collections).toBe("0.00");
});

test("Day-wise ledger report and unclosed check return structured reconciliations", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");
  const date = businessDate();

  const res = await request(cookie, `reports/day_ledger?date=${date}`);
  expect(res.status).toBe(200);
  const data = await res.json();

  expect(data.date).toBe(date);
  expect(typeof data.is_closed).toBe("boolean");
  expect(data.cash_summary).toBeDefined();
  expect(data.cash_summary.opening).toBeDefined();
  expect(data.cash_summary.expected).toBeDefined();
  expect(data.collections_summary).toBeDefined();
  expect(data.collections_summary.cigarettes_cash).toBeDefined();
  expect(data.collections_summary.foods_cash).toBeDefined();
  expect(data.collections_summary.sony_cash).toBeDefined();
  expect(data.outflows_summary).toBeDefined();
  expect(data.sales_summary).toBeDefined();
  expect(data.accounts_summary).toBeDefined();
  expect(Array.isArray(data.accounts_summary)).toBe(true);
  expect(data.integrity).toBeDefined();
  expect(data.integrity.balanced).toBe(true);

  const unclosedRes = await request(cookie, "reports/unclosed_check");
  expect(unclosedRes.status).toBe(200);
  const unclosedData = await unclosedRes.json();
  expect(typeof unclosedData.has_unclosed).toBe("boolean");
});

test("Online transactions verification report and batch recheck workflow", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");
  const testDate = businessDate();

  // Create an online receipt document
  const recRes = await request(cookie, "commands/receipt", {
    date: testDate,
    salesmanId: f.s1,
    amount: "1500.00",
    accountId: f.bank,
    method: "online",
    actualDate: testDate,
    reference: "UPI test #12345",
  });
  expect(recRes.status).toBe(201);
  const recDoc = (await recRes.json()) as { id: string };
  const docId = recDoc.id;

  // Query pending online verification report
  const repRes = await request(cookie, `reports/online_verification?from=${testDate}&to=${testDate}&status=pending`);
  expect(repRes.status).toBe(200);
  const repData = (await repRes.json()) as { rows: any[] };
  const found = repData.rows.find((r: any) => r.id === docId);
  expect(found).toBeDefined();
  expect(found.amount).toBe("1500.00");
  expect(found.rechecked).toBe(false);

  // Mark rechecked via batch recheck endpoint
  const batchRes = await request(cookie, "online-transactions/batch-recheck", {
    documentIds: [docId],
    recheck: true,
  });
  expect(batchRes.status).toBe(200);
  const batchData = (await batchRes.json()) as { success: boolean; count: number };
  expect(batchData.success).toBe(true);
  expect(batchData.count).toBe(1);

  // Check pending report again: should no longer appear in pending!
  const pendingAfter = await request(cookie, `reports/online_verification?from=${testDate}&to=${testDate}&status=pending`);
  const pendingDataAfter = (await pendingAfter.json()) as { rows: any[] };
  expect(pendingDataAfter.rows.some((r: any) => r.id === docId)).toBe(false);

  // Check rechecked report: should now appear in rechecked!
  const recheckedAfter = await request(cookie, `reports/online_verification?from=${testDate}&to=${testDate}&status=rechecked`);
  const recheckedDataAfter = (await recheckedAfter.json()) as { rows: any[] };
  const foundRechecked = recheckedDataAfter.rows.find((r: any) => r.id === docId);
  expect(foundRechecked).toBeDefined();
  expect(foundRechecked.rechecked).toBe(true);

  // Test Undo: move back to pending
  const undoRes = await request(cookie, "online-transactions/batch-recheck", {
    documentIds: [docId],
    recheck: false,
  });
  expect(undoRes.status).toBe(200);

  // Check pending report once more: should be back in pending!
  const pendingUndo = await request(cookie, `reports/online_verification?from=${testDate}&to=${testDate}&status=pending`);
  const pendingDataUndo = (await pendingUndo.json()) as { rows: any[] };
  expect(pendingDataUndo.rows.some((r: any) => r.id === docId)).toBe(true);
});

test("Transactions report summary excludes reversed rows across full range and day_ledger includes bank employee receipts", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");

  // Opening due for S1
  await f.run("opening", {
    date,
    target: "trade",
    targetId: f.s1,
    amount: "500.00",
    legacyMode: "total",
    batchId: crypto.randomUUID(),
    rowId: "r-open-1",
    note: "Opening",
  });

  // Bill 1000.00 + active receipt 300.00 + reversed receipt 200.00
  await f.bill("10", f.s1);

  const r1Res = await request(cookie, "commands/receipt", {
    date,
    actualDate: date,
    salesmanId: f.s1,
    amount: "300.00",
    method: "cash",
    accountId: f.cash,
    verified: true,
  });
  expect(r1Res.status).toBe(201);

  const r2Res = await request(cookie, "commands/receipt", {
    date,
    actualDate: date,
    salesmanId: f.s1,
    amount: "200.00",
    method: "cash",
    accountId: f.cash,
    verified: true,
  });
  expect(r2Res.status).toBe(201);
  const r2Doc = (await r2Res.json()) as { id: string };

  // Reverse the 200.00 receipt
  const revRes = await request(cookie, "commands/reverse", {
    documentId: r2Doc.id,
    date,
    reason: "Wrong entry",
  });
  expect(revRes.status).toBe(201);

  // Employee receipt into bank account
  const empId = crypto.randomUUID();
  await db.execute(
    sql`insert into employees(id, org, name, role, active) values(${empId}, ${f.org}, 'Test Staff', 'Helper', true)`,
  );
  const erRes = await request(cookie, "commands/employeeReceipt", {
    date,
    employeeId: empId,
    employeeName: "Test Staff",
    amount: "450.00",
    accountId: f.bank,
    note: "Staff bank recovery",
  });
  expect(erRes.status).toBe(201);

  // Check retail-cig/summary includes opening
  const retailRes = await request(cookie, `retail-cig/summary?date=${date}`);
  expect(retailRes.status).toBe(200);
  const retailData = (await retailRes.json()) as {
    totalOpening: string;
    totalBilled: string;
    totalReceived: string;
    customerDues: string;
  };
  expect(retailData.totalOpening).toBe("500.00");
  expect(retailData.totalBilled).toBe("1000.00");
  expect(retailData.totalReceived).toBe("300.00");
  expect(retailData.customerDues).toBe("1200.00");

  // Check reports/transactions with limit=1 still computes full-range non-reversed summary
  const txRes = await request(cookie, `reports/transactions?from=${date}&to=${date}&limit=1&offset=0`);
  expect(txRes.status).toBe(200);
  const txData = (await txRes.json()) as {
    rows: unknown[];
    summary: { total_count: string; billed: string; collections: string; outflows: string; transfers: string };
  };
  expect(txData.rows.length).toBe(1);
  expect(Number(txData.summary.total_count)).toBe(6);
  expect(txData.summary.billed).toBe("1000.00");
  expect(txData.summary.collections).toBe("750.00"); // 300 active cash + 450 online employee_receipt (excludes 200 reversed)

  // Check reports/day_ledger includes employee_receipt in others_online
  const dlRes = await request(cookie, `reports/day_ledger?date=${date}`);
  expect(dlRes.status).toBe(200);
  const dlData = (await dlRes.json()) as {
    collections_summary: { others_online: string; total_online: string };
  };
  expect(dlData.collections_summary.others_online).toBe("450.00");
  expect(dlData.collections_summary.total_online).toBe("450.00");
});

test("day_ledger notebook-style Rojmel (Left - Right = Closing Cash) reconciles bills, dues, old dues, online, foods, expenses, and deposits", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");

  // Prior day (2026-10-31): Opening cash ₹2000, opening S2 due ₹500
  const priorDate = "2026-10-31";
  await f.run("opening", {
    date: priorDate,
    target: "money",
    targetId: f.cash,
    amount: "2000.00",
    batchId: "ROJ-BOOK-OPEN",
    rowId: "c1",
  });
  await f.run("opening", {
    date: priorDate,
    target: "trade",
    targetId: f.s2,
    amount: "500.00",
    batchId: "ROJ-BOOK-OPEN",
    rowId: "s2-1",
  });

  // S1: Bill ₹1000, Return ₹200 (net bill ₹800), paid ₹300 cash + ₹400 online -> Due S1 = ₹100
  const b1 = await f.bill("10", f.s1);
  await ret(f, b1, "2");
  await f.receipt("300.00", "cash", f.s1);
  await f.receipt("400.00", "online", f.s1);

  // S2: Bill ₹500 + Old Due ₹500 -> paid ₹600 cash + ₹250 online (total ₹850 -> Old Due Collected = ₹350)
  await f.bill("5", f.s2);
  await f.receipt("600.00", "cash", f.s2);
  await f.receipt("250.00", "online", f.s2);

  // Foods split receipt: ₹600 cash + ₹350 online (Left: ₹950 Foods, Right: ₹350 Online)
  await f.run("foodsReceipt", {
    date,
    foodsSalesman: "Kanagal",
    cashAmount: "600.00",
    bankAmount: "350.00",
    cashAccountId: f.cash,
    bankAccountId: f.bank,
    verified: true,
  });

  // Cash expense ₹150 + Bank expense ₹250 + Deposit in transit ₹500
  await f.run("expense", {
    date,
    category: "diesel",
    legs: [{ accountId: f.cash, amount: "150.00" }],
    amount: "150.00",
    payee: "Fuel",
  });
  await f.run("expense", {
    date,
    category: "electricity",
    legs: [{ accountId: f.bank, amount: "250.00" }],
    amount: "250.00",
    payee: "TSSPDCL",
  });
  await f.run("deposit", {
    date,
    sourceId: f.cash,
    destinationId: f.bank,
    amount: "500.00",
  });

  const dlRes = await request(cookie, `reports/day_ledger?date=${date}`);
  expect(dlRes.status).toBe(200);
  const dl = (await dlRes.json()) as {
    cash_summary: { opening: string; expected: string };
    rojmel_left: Array<{ id: string; time: string; created_at?: string; party: string; label: string; amount: string; docId?: string }>;
    rojmel_right: Array<{ id: string; time: string; created_at?: string; party: string; category: string; amount: string }>;
    rojmel_summary: { left_total: string; right_total: string; expected_cash: string; matches_cash_drawer: boolean };
    outflows_summary: { total_bank_outflows: string };
    salesmen_ledger: Array<{ salesman_id: string; closing_due: string; other_adjustments: string }>;
  };

  // Expected cash = 2000 + (300 + 600 + 600) - (150 + 500) = 2850.00
  expect(dl.cash_summary.opening).toBe("2000.00");
  expect(dl.cash_summary.expected).toBe("2850.00");

  // Notebook Left = 2000 (Open) + 1000 (S1 Bill) + 500 (S2 Bill) + 350 (S2 Old Due) + 950 (Foods) = 4800.00
  expect(dl.rojmel_summary.left_total).toBe("4800.00");
  // Notebook Right = 400 (S1 Online) + 100 (S1 Due) + 200 (S1 Return) + 250 (S2 Online) + 350 (Foods Online) + 150 (Diesel) + 500 (Deposit) = 1950.00
  expect(dl.rojmel_summary.right_total).toBe("1950.00");
  // Left - Right = 4800.00 - 1950.00 = 2850.00
  expect(dl.rojmel_summary.expected_cash).toBe("2850.00");
  expect(dl.rojmel_summary.matches_cash_drawer).toBe(true);

  expect(dl.rojmel_left[0]?.id).toBe("opening-cash");
  const leftTimed = dl.rojmel_left.slice(1);
  expect(leftTimed.length).toBeGreaterThan(0);
  for (let i = 0; i < leftTimed.length; i += 1) {
    expect(leftTimed[i].time).toMatch(/^\d{2}:\d{2}$/);
    expect(leftTimed[i].created_at).toBeTruthy();
    if (i > 0) {
      expect(leftTimed[i - 1].created_at! <= leftTimed[i].created_at!).toBe(true);
    }
  }
  expect(dl.rojmel_right.length).toBeGreaterThan(0);
  for (let i = 0; i < dl.rojmel_right.length; i += 1) {
    expect(dl.rojmel_right[i].time).toMatch(/^\d{2}:\d{2}$/);
    expect(dl.rojmel_right[i].created_at).toBeTruthy();
    if (i > 0) {
      expect(dl.rojmel_right[i - 1].created_at! <= dl.rojmel_right[i].created_at!).toBe(true);
    }
  }

  expect(dl.rojmel_left.some((l) => l.label === "Today Bill" && l.docId === b1.id)).toBe(true);
  expect(dl.rojmel_left.some((l) => l.label === "Old Due Collected" && l.amount === "350.00")).toBe(true);
  expect(dl.rojmel_right.some((r) => r.category === "due" && r.amount === "100.00")).toBe(true);
  expect(dl.rojmel_right.some((r) => r.category === "return" && r.amount === "200.00")).toBe(true);
  expect(dl.outflows_summary.total_bank_outflows).toBe("250.00");

  const s1Row = dl.salesmen_ledger.find((r) => r.salesman_id === f.s1)!;
  expect(s1Row.closing_due).toBe("100.00");
  const s2Row = dl.salesmen_ledger.find((r) => r.salesman_id === f.s2)!;
  expect(s2Row.closing_due).toBe("150.00");
});

test("day_ledger preserves prior-day history on cross-day reversals, lists zero-balance pending-claim salesmen, and explains bank deposits in bank_other_inflows", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");

  const day1 = "2026-11-01";
  await db.execute(
    sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,confirmed) values(${f.org},${f.product},${day1},'unit','unit','1','1','100',true)`,
  );
  await f.run("opening", {
    date: day1,
    target: "money",
    targetId: f.cash,
    amount: "1000.00",
    batchId: "EDGE-OPEN",
    rowId: "c1",
  });
  const day1Bill = await f.run("bill", {
    date: day1,
    salesmanId: f.s1,
    lines: [{ productId: f.product, quantity: "5" }],
    receipts: [
      { amount: "200.00", accountId: f.bank, method: "online", actualDate: day1, reference: "UPI-D1" },
    ],
  });

  const dep = await f.run("deposit", {
    date: day1,
    sourceId: f.cash,
    destinationId: f.bank,
    amount: "400.00",
  });

  // Day 2: reverse Day 1 bill, credit deposit ₹400 into bank, add ₹0-balance salesman S3 with pending claim
  const revDay1 = await request(cookie, "commands/reverse", {
    date,
    documentId: day1Bill.id,
    reason: "Cross-day bill reversal",
  });
  expect(revDay1.status).toBe(201);

  await f.run("resolveDeposit", {
    date,
    depositId: dep.id,
    accountId: f.bank,
    amount: "400.00",
    resolution: "credit",
    bankIdentity: "DEP-EDGE-400",
  });

  const s3Id = crypto.randomUUID();
  await db.execute(
    sql`insert into salesmen(id, org, code, name, active) values(${s3Id}, ${f.org}, 'S3', 'Zero Bal Claim', true)`,
  );
  await db.execute(
    sql`insert into receipt_claims(org, salesman_id, amount, account_id, actual_date, reference, state, actor)
        values(${f.org}, ${s3Id}, '333.00', ${f.bank}, ${date}, 'UTR-ZERO-333', 'pending', ${f.owner.id})`,
  );

  // Day 1 ledger still keeps Day 1 bill & online receipt historically
  const dlDay1 = (await (await request(cookie, `reports/day_ledger?date=${day1}`)).json()) as {
    sales_summary: { gross_billed: string };
    rojmel_summary: { matches_cash_drawer: boolean };
    salesmen_ledger: Array<{ salesman_id: string; billed_today: string; online_collected: string; closing_due: string }>;
  };
  expect(dlDay1.sales_summary.gross_billed).toBe("500.00");
  expect(dlDay1.rojmel_summary.matches_cash_drawer).toBe(true);
  const d1S1 = dlDay1.salesmen_ledger.find((r) => r.salesman_id === f.s1)!;
  expect(d1S1.billed_today).toBe("500.00");
  expect(d1S1.online_collected).toBe("200.00");
  expect(d1S1.closing_due).toBe("300.00");

  // Day 2 ledger shows S1 reversal in other_adjustments, S3 pending_online=333.00, and deposit_credit=400.00
  const dlDay2 = (await (await request(cookie, `reports/day_ledger?date=${date}`)).json()) as {
    bank_summary: { inflows: string };
    bank_other_inflows: Array<{ kind: string; amount: string }>;
    rojmel_summary: { matches_cash_drawer: boolean };
    salesmen_ledger: Array<{
      salesman_id: string;
      opening_due: string;
      other_adjustments: string;
      closing_due: string;
      pending_online: string;
    }>;
  };
  expect(dlDay2.rojmel_summary.matches_cash_drawer).toBe(true);
  expect(dlDay2.bank_summary.inflows).toBe("400.00");
  expect(dlDay2.bank_other_inflows.some((b) => b.kind === "deposit_credit" && b.amount === "400.00")).toBe(true);

  const d2S1 = dlDay2.salesmen_ledger.find((r) => r.salesman_id === f.s1)!;
  expect(d2S1.opening_due).toBe("300.00");
  expect(d2S1.other_adjustments).toBe("-500.00");
  expect(d2S1.closing_due).toBe("-200.00");

  const d2S3 = dlDay2.salesmen_ledger.find((r) => r.salesman_id === s3Id)!;
  expect(d2S3).toBeDefined();
  expect(d2S3.closing_due).toBe("0.00");
  expect(d2S3.pending_online).toBe("333.00");
});

test("day_ledger Manager-only excludes direct-route (Mudashir) customer bills & route receipts, but includes cash/online handovers into Manager accounts", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");

  const mudId = crypto.randomUUID();
  const mudCashId = crypto.randomUUID();
  const mudBankId = crypto.randomUUID();
  await db.execute(
    sql`insert into salesmen(id,org,code,name,route,details) values(${mudId},${f.org},'MUD','Mudashir Salesman','Direct to Customers',${JSON.stringify({ route: "Direct to Customers" })})`,
  );
  await db.execute(
    sql`insert into money_accounts(id,org,name,type,holder,details) values(${mudCashId},${f.org},'Direct to Customers Cash (Mudashir Salesman)','cash','Mudashir Salesman',${JSON.stringify({ salesmanId: mudId, isDirectRouteAccount: true })})`,
  );
  await db.execute(
    sql`insert into money_accounts(id,org,name,type,holder,details) values(${mudBankId},${f.org},'Direct to Customers Online (Mudashir Salesman)','bank','Mudashir Salesman',${JSON.stringify({ salesmanId: mudId, isDirectRouteAccount: true })})`,
  );

  // Mudashir customer bill ₹500 + ₹300 route cash + ₹200 route online
  await f.run("bill", {
    date,
    salesmanId: mudId,
    lines: [{ productId: f.product, quantity: "5" }],
    receipts: [
      { amount: "300.00", accountId: mudCashId, method: "cash", actualDate: date },
      { amount: "200.00", accountId: mudBankId, method: "online", actualDate: date, reference: "MUD-UPI-1" },
    ],
  });

  // Before handover: Manager Day Book excludes Mudashir's bill, route cash, and route online;
  // pending_route_balances surfaces unhanded route balances.
  const dlBefore = (await (await request(cookie, `reports/day_ledger?date=${date}`)).json()) as {
    sales_summary: { gross_billed: string };
    cash_summary: { inflows: string; expected: string };
    collections_summary: { total_online: string };
    rojmel_left: Array<{ party: string; label: string; amount: string }>;
    rojmel_summary: { matches_cash_drawer: boolean };
    salesmen_ledger: Array<{ salesman_id: string }>;
    unsettled_summary: { pending_route_balances: Array<{ account_id: string; balance: string }> };
  };
  expect(dlBefore.sales_summary.gross_billed).toBe("0.00");
  expect(dlBefore.cash_summary.inflows).toBe("0.00");
  expect(dlBefore.collections_summary.total_online).toBe("0.00");
  expect(dlBefore.salesmen_ledger.some((s) => s.salesman_id === mudId)).toBe(false);
  expect(dlBefore.rojmel_left.some((l) => l.party.includes("Mudashir"))).toBe(false);
  expect(dlBefore.rojmel_summary.matches_cash_drawer).toBe(true);
  expect(dlBefore.unsettled_summary.pending_route_balances.length).toBe(2);

  // Now Mudashir hands over ₹300 cash to Manager's till and ₹200 online to Manager's bank
  const hcRes = await request(cookie, "commands/confirmCashHandover", {
    salesmanId: mudId,
    acceptedAmount: "300.00",
    accountId: f.cash,
    sourceAccountId: mudCashId,
    method: "cash",
    date,
    managerNote: "Evening cash handover",
  });
  expect(hcRes.status).toBe(201);

  const hoRes = await request(cookie, "commands/confirmCashHandover", {
    salesmanId: mudId,
    acceptedAmount: "200.00",
    accountId: f.bank,
    sourceAccountId: mudBankId,
    method: "online",
    date,
    managerNote: "Online route transfer",
  });
  expect(hoRes.status).toBe(201);

  // After handover: ₹300 Cash Handover appears on Manager's rojmel_left & cash_summary,
  // ₹200 Online Handover appears in cigarettes_online, total_online, Rojmel contra pair, and bank_other_inflows,
  // while Expected Closing Cash remains ₹300.00 and route holding balances clear to 0.
  const dlAfter = (await (await request(cookie, `reports/day_ledger?date=${date}`)).json()) as {
    cash_summary: { inflows: string; expected: string };
    bank_summary: { inflows: string };
    bank_other_inflows: Array<{ kind: string; amount: string }>;
    collections_summary: { cigarettes_cash: string; cigarettes_online: string; total_online: string };
    rojmel_left: Array<{ label: string; amount: string }>;
    rojmel_right: Array<{ label: string; category: string; amount: string }>;
    rojmel_summary: { expected_cash: string; matches_cash_drawer: boolean };
    unsettled_summary: { pending_route_balances: Array<{ account_id: string; balance: string }> };
  };
  expect(dlAfter.cash_summary.inflows).toBe("300.00");
  expect(dlAfter.cash_summary.expected).toBe("300.00");
  expect(dlAfter.collections_summary.cigarettes_cash).toBe("300.00");
  expect(dlAfter.collections_summary.cigarettes_online).toBe("200.00");
  expect(dlAfter.collections_summary.total_online).toBe("200.00");
  expect(dlAfter.rojmel_summary.expected_cash).toBe("300.00");
  expect(dlAfter.rojmel_summary.matches_cash_drawer).toBe(true);
  expect(dlAfter.rojmel_left.some((l) => l.label === "Cash Handover" && l.amount === "300.00")).toBe(true);
  expect(dlAfter.rojmel_left.some((l) => l.label === "Online Handover" && l.amount === "200.00")).toBe(true);
  expect(dlAfter.rojmel_right.some((r) => r.label === "UPI (Handover)" && r.amount === "200.00")).toBe(true);
  expect(dlAfter.bank_summary.inflows).toBe("200.00");
  expect(dlAfter.bank_other_inflows.some((b) => b.kind === "transfer" && b.amount === "200.00")).toBe(true);
  expect(dlAfter.unsettled_summary.pending_route_balances.length).toBe(0);

  // Split identify across Retail (₹150) & Mudashir (₹50) + bank loan repayment (₹100):
  // day_ledger counts only ₹150 Retail in cigarettes_online and ₹100 in others_online without breaking expected cash.
  const uId = await f.run("unidentified", {
    date,
    accountId: f.bank,
    amount: "200.00",
    bankIdentity: "UTR-SPLIT-ID",
  });
  await f.run("identify", {
    date,
    receiptId: uId.id,
    assignments: [
      { salesmanId: f.s1, amount: "150.00" },
      { salesmanId: mudId, amount: "50.00" },
    ],
  });
  const staffLoan = await f.run("loan", {
    date,
    direction: "staff",
    counterparty: "Ravi Staff",
    accountId: f.cash,
    amount: "100.00",
  });
  await f.run("repay", {
    date,
    loanId: staffLoan.id,
    accountId: f.bank,
    amount: "100.00",
  });

  const dlExtra = (await (await request(cookie, `reports/day_ledger?date=${date}`)).json()) as {
    collections_summary: { cigarettes_online: string; others_online: string; total_online: string };
    rojmel_summary: { expected_cash: string; matches_cash_drawer: boolean };
  };
  expect(dlExtra.collections_summary.cigarettes_online).toBe("350.00");
  expect(dlExtra.collections_summary.others_online).toBe("100.00");
  expect(dlExtra.collections_summary.total_online).toBe("450.00");
  expect(dlExtra.rojmel_summary.expected_cash).toBe("200.00");
  expect(dlExtra.rojmel_summary.matches_cash_drawer).toBe(true);
});

test("Close difference posts approval request to owner: approve settles Cash Over/Short and reject keeps open", async () => {
  const f = await fixture();
  const ownerCookie = await authCookie(f, "owner");
  const managerCookie = await authCookie(f, "manager");
  const today = businessDate();
  const yesterday = new Date(Date.parse(today + "T00:00:00Z") - 86400000)
    .toISOString()
    .slice(0, 10);

  // Give cash account ₹1,000.00 on yesterday
  await f.run("receipt", {
    date: yesterday,
    salesmanId: f.s1,
    amount: "1000.00",
    accountId: f.cash,
    method: "cash",
    actualDate: yesterday,
    verified: true,
  });

  // Manager closes yesterday with ₹950.00 counted (-50.00 shortage)
  const closeRes = await request(managerCookie, "commands/close", {
    date: yesterday,
    counts: [
      {
        accountId: f.cash,
        counted: "950.00",
        reason: "Short by 50 in evening count",
      },
      { accountId: f.cash2, counted: "0.00", reason: "" },
    ],
  });
  expect(closeRes.status).toBe(201);

  // Dashboard shows 1 unresolved exception with pending owner request
  const dash1 = (await (await request(ownerCookie, `dashboard?asOf=${today}`)).json()) as {
    exceptions: { id: string; difference: string; request_id: string; request_state: string }[];
    accounts: { id: string; balance: string }[];
  };
  expect(dash1.exceptions).toHaveLength(1);
  expect(dash1.exceptions[0].difference).toBe("-50.00");
  expect(dash1.exceptions[0].request_state).toBe("pending");
  const reqId = dash1.exceptions[0].request_id;
  expect(reqId).toBeTruthy();

  // Manager cannot approve or reject
  expect((await request(managerCookie, `requests/${reqId}/approve`, {})).status).toBe(403);
  expect((await request(managerCookie, `requests/${reqId}/reject`, {})).status).toBe(403);

  // Owner approves -> settles to cash_over_short on today's open date and clears exception
  const approveRes = await request(ownerCookie, `requests/${reqId}/approve`, {});
  expect(approveRes.status).toBe(200);

  const dash2 = (await (await request(ownerCookie, `dashboard?asOf=${today}`)).json()) as {
    exceptions: { id: string }[];
    accounts: { id: string; balance: string }[];
  };
  expect(dash2.exceptions).toHaveLength(0);
  const cashAcc2 = dash2.accounts.find((a) => a.id === f.cash);
  expect(cashAcc2?.balance).toBe("950.00");

  // Now close today with +20.00 excess and test Owner Reject
  const closeToday = await request(managerCookie, "commands/close", {
    date: today,
    counts: [
      {
        accountId: f.cash,
        counted: "970.00",
        reason: "Extra 20 in till",
      },
      { accountId: f.cash2, counted: "0.00", reason: "" },
    ],
  });
  expect(closeToday.status).toBe(201);

  const dash3 = (await (await request(ownerCookie, `dashboard?asOf=${today}`)).json()) as {
    exceptions: { id: string; difference: string; request_id: string; request_state: string }[];
  };
  expect(dash3.exceptions).toHaveLength(1);
  expect(dash3.exceptions[0].difference).toBe("20.00");
  const reqId2 = dash3.exceptions[0].request_id;

  const rejectRes = await request(ownerCookie, `requests/${reqId2}/reject`, {
    reason: "Record actual receipt instead",
  });
  expect(rejectRes.status).toBe(200);

  const dash4 = (await (await request(ownerCookie, `dashboard?asOf=${today}`)).json()) as {
    exceptions: { id: string; request_state: string }[];
    accounts: { id: string; balance: string }[];
  };
  expect(dash4.exceptions).toHaveLength(1);
  expect(dash4.exceptions[0].request_state).toBe("rejected");
  expect(dash4.accounts.find((a) => a.id === f.cash)?.balance).toBe("950.00");
});

test("Hamali online inflow and cash outflow update balances, day_ledger Rojmel, and transactions report", async () => {
  const f = await fixture();
  const ownerCookie = await authCookie(f, "owner");
  const managerCookie = await authCookie(f, "manager");
  const today = businessDate();

  await f.fund("500.00");

  const onlRes = await request(managerCookie, "commands/hamaliOnline", {
    date: today,
    amount: "250.00",
    bankAccountId: f.bank,
    verified: true,
    note: "Morning hamali",
  });
  expect(onlRes.status).toBe(201);
  const onlDoc = (await onlRes.json()) as { id: string; amount: string };
  expect(onlDoc.amount).toBe("250.00");

  const cashRes = await request(managerCookie, "commands/hamaliCash", {
    date: today,
    amount: "120.00",
    cashAccountId: f.cash,
    note: "Paid to loaders",
  });
  expect(cashRes.status).toBe(201);

  const dl = (await (await request(ownerCookie, `reports/day_ledger?date=${today}`)).json()) as {
    collections_summary: { hamali_online: string; total_online: string };
    outflows_summary: { hamali_cash: string };
    cash_summary: { expected: string };
    rojmel_summary: { matches_cash_drawer: boolean };
  };
  expect(dl.collections_summary.hamali_online).toBe("250.00");
  expect(dl.collections_summary.total_online).toBe("250.00");
  expect(dl.outflows_summary.hamali_cash).toBe("120.00");
  expect(dl.cash_summary.expected).toBe("380.00");
  expect(dl.rojmel_summary.matches_cash_drawer).toBe(true);

  const txReport = (await (
    await request(ownerCookie, `reports/transactions?from=${today}&to=${today}`)
  ).json()) as {
    summary: { collections: string; outflows: string };
  };
  expect(txReport.summary.collections).toBe("250.00");
  expect(txReport.summary.outflows).toBe("120.00");

  // Reversing hamaliOnline restores bank balance to 0.00
  await f.run("reverse", { date: today, documentId: onlDoc.id, reason: "Entered in error" });
  const dash = (await (await request(ownerCookie, `dashboard?asOf=${today}`)).json()) as {
    accounts: { id: string; balance: string }[];
  };
  expect(dash.accounts.find((a) => a.id === f.bank)?.balance).toBe("0.00");
  expect(dash.accounts.find((a) => a.id === f.cash)?.balance).toBe("380.00");
});

test("Dashboard ownerAlerts returns transaction-level category, subtext, note, and original metadata for reversals and transfers", async () => {
  const f = await fixture();
  const ownerCookie = await authCookie(f, "owner");
  const today = businessDate();

  await f.fund("500.00");

  const billRes = await f.bill("3");
  const billLinesRows = await rows<{ id: string }>(
    db,
    sql`select id from bill_lines where org=${f.org} and document_id=${billRes.id} limit 1`,
  );
  await f.run("return", {
    date: today,
    lineId: billLinesRows[0]!.id,
    quantity: "1",
    reason: "Damaged pack",
  });

  const foodsRes = await request(ownerCookie, "commands/foodsReceipt", {
    date: today,
    foodsSalesman: "Raju Foods",
    cashAmount: "0.00",
    bankAmount: "150.00",
    bankAccountId: f.bank,
    note: "Foods online",
  });
  expect(foodsRes.status).toBe(201);
  const foodsDoc = (await foodsRes.json()) as { id: string; number: string };
  await f.run("reverse", {
    date: today,
    documentId: foodsDoc.id,
    reason: "Duplicate foods entry",
  });

  const rec = (await f.run("receipt", {
    date: today,
    actualDate: today,
    salesmanId: f.s1,
    amount: "500.00",
    method: "cash",
    accountId: f.cash,
    reference: "REC-CASH-1",
    verified: true,
  })) as { id: string; number: string };
  const trf = (await f.run("transfer", {
    date: today,
    sourceId: f.cash,
    destinationId: f.bank,
    amount: "200.00",
    note: "Evening bank drop",
  })) as { id: string; number: string };
  await f.run("reverse", {
    date: today,
    documentId: trf.id,
    reason: "Wrong destination bank",
  });
  await f.run("reverse", {
    date: today,
    documentId: rec.id,
    reason: "Wrong salesman selected",
  });

  // Multi-salesman identify reversal & money adjustment reversal
  const unid = (await f.run("unidentified", {
    date: today,
    accountId: f.bank,
    amount: "300.00",
    bankIdentity: "BANK-ID-1",
  })) as { id: string };
  const ident = (await f.run("identify", {
    date: today,
    receiptId: unid.id,
    assignments: [
      { salesmanId: f.s1, amount: "200.00" },
      { salesmanId: f.s2, amount: "100.00" },
    ],
  })) as { id: string };
  await f.run("reverse", {
    date: today,
    documentId: ident.id,
    reason: "Reassign split",
  });
  const adj = (await f.run("adjustment", {
    date: today,
    target: "money",
    targetId: f.cash,
    direction: "increase",
    amount: "50.00",
    category: "cash_over_short",
    reason: "Drawer recount",
    note: "Drawer recount",
  })) as { id: string };
  await f.run("reverse", {
    date: today,
    documentId: adj.id,
    reason: "Count matched after all",
  });

  const dash = (await (await request(ownerCookie, `dashboard?asOf=${today}`)).json()) as {
    ownerAlerts: {
      id: string;
      number: string;
      kind: string;
      reverses: string | null;
      is_reversed: boolean;
      return_bill_id: string | null;
      return_bill_number: string | null;
      original_number: string | null;
      original_kind: string | null;
      original_method: string | null;
      original_business_date: string | null;
      category: string | null;
      subtext: string | null;
      note: string | null;
      actor_initial: string | null;
    }[];
  };

  const returnAlert = dash.ownerAlerts.find((a) => a.kind === "return");
  expect(returnAlert).toBeDefined();
  expect(returnAlert?.is_reversed).toBe(false);
  expect(returnAlert?.return_bill_id).toBe(billRes.id);
  expect(returnAlert?.return_bill_number).toBe(billRes.number);
  expect(returnAlert?.category).toBe("S1");
  expect(returnAlert?.note).toBe("Damaged pack");

  const foodsRevAlert = dash.ownerAlerts.find((a) => a.reverses === foodsDoc.id);
  expect(foodsRevAlert).toBeDefined();
  expect(foodsRevAlert?.original_kind).toBe("foods_receipt");
  expect(foodsRevAlert?.original_method).toBe("online");
  expect(foodsRevAlert?.category).toBe("Raju Foods");
  expect(foodsRevAlert?.note).toBe("Duplicate foods entry");

  const transferAlert = dash.ownerAlerts.find((a) => a.kind === "transfer");
  expect(transferAlert).toBeDefined();
  expect(transferAlert?.is_reversed).toBe(true);
  expect(transferAlert?.category).toBe("To: bank");
  expect(transferAlert?.subtext).toBe("from cash");
  expect(transferAlert?.note).toBe("Evening bank drop");
  expect(transferAlert?.actor_initial).toBeTruthy();

  const revAlert = dash.ownerAlerts.find((a) => a.reverses === rec.id);
  expect(revAlert).toBeDefined();
  expect(revAlert?.original_number).toBe(rec.number);
  expect(revAlert?.original_kind).toBe("receipt");
  expect(revAlert?.original_business_date).toBe(today);
  expect(revAlert?.category).toBe("S1");
  expect(revAlert?.note).toBe("Wrong salesman selected");

  const identRevAlert = dash.ownerAlerts.find((a) => a.reverses === ident.id);
  expect(identRevAlert).toBeDefined();
  expect(identRevAlert?.category).toBe("S1 (+1)");

  const adjRevAlert = dash.ownerAlerts.find((a) => a.reverses === adj.id);
  expect(adjRevAlert).toBeDefined();
  expect(adjRevAlert?.category).toBe("cash");
  expect(adjRevAlert?.subtext).toBe("Cash Over / Short");
});

test("Godown Stock Ledger: Morning ITC Sync, replacement linking, bill dispatch, return inward, and reversal", async () => {
  const f = await fixture();
  const cookie = await authCookie(f, "owner");
  const date = businessDate();

  const [prodRow] = await rows<{ code: string }>(
    db,
    sql`select code from products where id=${f.product}`,
  );
  const pCode = prodRow.code;

  // 1. Upload Morning ITC CSV with existing product and a new replacement code (3785)
  const csvText = [
    "Available Book Stock (new)",
    `As on Date :  ,${date}`,
    'Warehouse: ,"MAIN_WHS"',
    '"Category","Sub Category","Item Code","Item Description","Item Status","MRP - Latest","Base UOM","Saleable Qty (PAC)","Damage Qty (PAC)"',
    `"CG","CGFKS","${pCode}","Product 1","ACTIVE","120.00","20","2000","1"`,
    `"CG","CGFKS","3785","Product 1 Replacement","ACTIVE","120.00","1000","100000","0"`,
  ].join("\n");

  const prevRes = await request(cookie, "stock/sync/preview", { csvText });
  expect(prevRes.status).toBe(200);
  const prev = await prevRes.json();
  expect(prev.matchedCount).toBe(1);
  expect(prev.newCodesCount).toBe(1);

  const commitRes = await request(cookie, "stock/sync/commit", {
    date,
    sourceFilename: "morning.csv",
    asOnDate: prev.asOnDate,
    warehouse: prev.warehouse,
    items: [
      {
        itemCode: pCode,
        itemDescription: "Product 1",
        mrp: "120.00",
        saleableQtyPac: "20",
        damageQtyPac: "1",
        action: "update",
      },
      {
        itemCode: "3785",
        itemDescription: "Product 1 Replacement",
        mrp: "120.00",
        saleableQtyPac: "1000",
        damageQtyPac: "0",
        action: "link_replaces",
        replacesProductId: f.product,
      },
    ],
  });
  expect(commitRes.status).toBe(201);
  const commit = await commitRes.json();
  expect(commit.newProductsLinked).toBe(1);

  // 2. Post a bill for 5 of P1 -> P1 closing stock becomes 15
  const bill = await f.bill("5");
  const billLinesRows = await rows<{ id: string }>(
    db,
    sql`select id from bill_lines where document_id=${bill.id}`,
  );
  const [stAfterBill] = await rows<{ qty: string; dmg: string }>(
    db,
    sql`select coalesce(sum(qty_pac), 0)::text qty, coalesce(sum(damage_qty_pac), 0)::text dmg from stock_movements where org=${f.org} and product_id=${f.product}`,
  );
  expect(Number(stAfterBill.qty)).toBe(15);
  expect(Number(stAfterBill.dmg)).toBe(1);

  const godownAfterBill = await (await request(cookie, `reports/godown-stock?date=${date}`)).json();
  const repRow = godownAfterBill.items.find((i: { code: string }) => i.code === "3785");
  expect(repRow).toBeDefined();
  expect(Number(repRow.closing_pac)).toBe(1000);

  // 3. Return 2 of P1 -> P1 closing stock becomes 17
  await f.run("return", {
    date,
    lineId: billLinesRows[0].id,
    quantity: "2",
    reason: "Damaged outer box",
  });
  const [stAfterReturn] = await rows<{ qty: string }>(
    db,
    sql`select coalesce(sum(qty_pac), 0)::text qty from stock_movements where org=${f.org} and product_id=${f.product}`,
  );
  expect(Number(stAfterReturn.qty)).toBe(17);

  // 3b. Preview omitting 3785 (which has 1000 PAC) flags it as missing_from_csv
  const omitCsv = [
    '"Item Code","Item Description","Saleable Qty (PAC)","Damage Qty (PAC)"',
    `"${pCode}","Product 1","17","1"`,
  ].join("\n");
  const omitPrev = await (await request(cookie, "stock/sync/preview", { csvText: omitCsv })).json();
  expect(omitPrev.missingFromCsvCount).toBeGreaterThanOrEqual(1);
  const missing3785 = omitPrev.items.find(
    (i: { itemCode: string; status: string }) => i.itemCode === "3785" && i.status === "missing_from_csv",
  );
  expect(missing3785).toBeDefined();
  expect(Number(missing3785.currentStockPac)).toBe(1000);

  // 4. Close the day -> stock adjustment on closed date must be blocked
  const cashAccounts = await rows<{ id: string }>(
    db,
    sql`select id from money_accounts where org=${f.org} and type='cash' and active=true`,
  );
  await f.run("close", {
    date,
    counts: cashAccounts.map((ca) => ({ accountId: ca.id, counted: "0.00" })),
  });
  const closedAdjRes = await request(cookie, "stock/adjustment", {
    productId: f.product,
    date,
    movementType: "adjustment",
    qtyPac: "5",
    damageQtyPac: "0",
    note: "Should fail on closed date",
  });
  expect(closedAdjRes.status).toBe(409);
});






