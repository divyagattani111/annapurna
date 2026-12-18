import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { bodyLimit } from "hono/body-limit";
import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { ZodError, z } from "zod";
import { db } from "@ledger/db";
import {
  commands,
  salesmanSchema,
  productSchema,
  accountSchema,
  id,
  date as dateSchema,
  cleanIndianPhone,
  stockSyncCommitSchema,
  stockAdjustmentSchema,
} from "@ledger/contracts";
import { parseItcStockCsv } from "./stockSync";
import { auth } from "./auth";
import {
  rows,
  command,
  DomainError,
  ensure,
  owner,
  ownerOrManager,
  auditEvent,
  lock,
  balance,
  customerBalance,
  ensureDirectRouteAccounts,
  checkDate,
  type Actor,
  type Row,
} from "./engine";
import {
  businessDate,
  money,
  D,
  csvCell,
  MoneyError,
  quoteFingerprint,
} from "./money";
import Decimal from "decimal.js";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
export const app = new Hono<{ Variables: { actor: Actor } }>();
app.use("*", secureHeaders());
app.use("*", bodyLimit({ maxSize: 11 * 1024 * 1024 }));
app.onError((e, c) => {
  if (e instanceof MoneyError)
    return c.json({ code: "FINANCIAL_VALIDATION", message: e.message }, 422);
  if (e instanceof ZodError)
    return c.json(
      {
        code: "VALIDATION",
        message: "Please check the entered fields",
        fields: e.issues,
      },
      400,
    );
  if (e instanceof DomainError)
    return c.json({ code: e.code, message: e.message }, e.status as 403);
  const code =
    (e as { code?: string }).code ??
    (e.cause as { code?: string } | undefined)?.code;
  if (code === "23505")
    return c.json(
      {
        code: "DUPLICATE",
        message: "This record, bank identity or posting already exists",
      },
      409,
    );
  if (code === "23503" || code === "23514")
    return c.json(
      {
        code: "INVALID_REFERENCE",
        message: "Invalid record relationship or financial constraint",
      },
      422,
    );
  const causeMsg =
    e.cause instanceof Error
      ? e.cause.message
      : (e as { cause?: unknown }).cause
        ? String((e as { cause?: unknown }).cause)
        : "";
  console.error(
    "API error",
    e.name,
    code ?? "internal",
    (e as Error).message,
    causeMsg,
    (e as Error).stack,
  );
  return c.json(
    {
      code: "INTERNAL",
      message:
        (e as Error).message || "Unable to save. Your draft is unchanged; retry with the same action key.",
    },
    500,
  );
});
app.get("/api/v1/health", async (c) => {
  await db.execute(sql`select 1`);
  return c.json({ status: "ok" });
});

// Helper: generate a 16-character HMAC token for public view links
export function getDocumentShareToken(docId: string): string {
  const secret = process.env.BETTER_AUTH_SECRET || "annapurna-family-ledger-share-key";
  return createHmac("sha256", secret).update(`doc:${docId}`).digest("hex").slice(0, 16);
}

// Public view-only document endpoint (no session auth required, verified by token)
app.get("/api/v1/public/documents/:id", async (c) => {
  const docId = id.parse(c.req.param("id"));
  const token = c.req.query("token") || "";
  const expected = getDocumentShareToken(docId);
  ensure(token === expected, "Invalid or expired document link", "FORBIDDEN", 403);

  const [d] = await rows(
    db,
    sql`select d.*,
      u.email as actor_email,
      u.name as actor_name,
      upper(substring(coalesce(u.email, u.name, 'U') from 1 for 1)) as actor_initial,
      o.name business_name,
      o.setup business_setup,
      s.name salesman_name,
      coalesce(s.phone, s.details->>'phone') salesman_phone,
      fs.name foods_salesman_name,
      fs.phone foods_salesman_phone,
      e.name employee_name,
      e.phone employee_phone,
      exists(select 1 from documents r where r.reverses=d.id and r.org=d.org) reversed,
      (select r.number from documents r where r.reverses=d.id and r.org=d.org limit 1) reversal_number,
      (select orig.number from documents orig where orig.id=d.reverses and orig.org=d.org limit 1) original_number
    from documents d
    join organizations o on o.id = d.org
    left join "user" u on u.id = d.actor
    left join salesmen s on s.id = d.salesman_id and s.org = d.org
    left join foods_salesmen fs on fs.id = case when (d.data->>'foodsSalesmanId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (d.data->>'foodsSalesmanId')::uuid else null end and fs.org = d.org
    left join employees e on e.id = case when (d.data->>'employeeId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (d.data->>'employeeId')::uuid else null end and e.org = d.org
    where d.id = ${docId}`,
  );
  ensure(d, "Record not found", "NOT_FOUND", 404);

  const [lines, attachments, openClaims] = await Promise.all([
    rows(
      db,
      sql`select l.* from bill_lines l where l.org=${d.org} and l.document_id=${docId} order by coalesce((l.snapshot->>'lineOrder')::int, 2147483647), l.id`,
    ),
    rows(
      db,
      sql`select id,mime,size from attachments where org=${d.org} and document_id=${docId}`,
    ),
    d.salesman_id
      ? rows(
        db,
        sql`select id, amount, actual_date, reference, state from receipt_claims where org=${d.org} and salesman_id=${d.salesman_id} and state = 'pending' order by actual_date desc`,
      )
      : ((d.data as Record<string, unknown> | null)?.foodsSalesmanId
        ? rows(
          db,
          sql`select id, amount, actual_date, reference, state from receipt_claims where org=${d.org} and foods_salesman_id=${(d.data as Record<string, unknown>).foodsSalesmanId as string} and state = 'pending' order by actual_date desc`,
        )
        : Promise.resolve([])),
  ]);

  return c.json({ ...d, lines, attachments, openClaims });
});
// Public registration/reset endpoints are deliberately not exposed. Owner provisioning uses server commands.
app.on(["GET", "POST"], "/api/v1/auth/*", async (c) => {
  const allowed = ["sign-in/email", "sign-out", "get-session"];
  const suffix = c.req.path.replace("/api/v1/auth/", "");
  if (!allowed.includes(suffix)) return c.json({ code: "NOT_FOUND" }, 404);
  return auth.handler(c.req.raw);
});
app.use("/api/v1/*", async (c, next) => {
  if (!["GET", "HEAD"].includes(c.req.method))
    ensure(
      c.req.header("origin") ===
      (process.env.APP_ORIGIN ?? "http://localhost:5173"),
      "Request origin is not allowed",
      "ORIGIN",
      403,
    );
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  ensure(session, "Please sign in", "UNAUTHORIZED", 401);
  const [m] = await rows<{
    org: string;
    role: "owner" | "manager";
    active: boolean;
    capabilities: Record<string, boolean>;
  }>(
    db,
    sql`select org,role,active,capabilities from members where user_id=${session.user.id}`,
  );
  ensure(m?.active, "Access revoked", "FORBIDDEN", 403);
  const salesmanId =
    (m.capabilities as unknown as Record<string, unknown>)?.salesmanId as string | undefined;
  c.set("actor", { id: session.user.id, ...m, salesmanId, email: session.user.email });
  await next();
});
app.get("/api/v1/me", async (c) => {
  const a = c.get("actor");
  const [org] = await rows(
    db,
    sql`select id,name,mode,setup from organizations where id=${a.org}`,
  );
  return c.json({ ...a, business: org, date: businessDate() });
});
app.get("/api/v1/masters", async (c) => {
  const a = c.get("actor");
  const [salesmen, products, accounts, customers] = await Promise.all([
    rows(db, sql`select * from salesmen where org=${a.org} order by code`),
    rows(
      db,
      sql`select p.*,c.id configuration_id,c.unit,c.base_unit,c.conversion,c.basis,c.rate,c.fractional,c.confirmed,c.effective_date,ppp.pcs_per_pack,coalesce(st.stock_qty_pac, 0)::text stock_qty_pac,coalesce(st.damage_qty_pac, 0)::text damage_qty_pac from products p left join lateral(select * from product_configurations x where x.org=p.org and x.product_id=p.id and x.effective_date<=${businessDate()} order by effective_date desc,created_at desc limit 1)c on true left join product_pack_pcs ppp on ppp.org=p.org and ppp.product_id=p.id left join lateral(select coalesce(sum(qty_pac), 0) stock_qty_pac, coalesce(sum(damage_qty_pac), 0) damage_qty_pac from stock_movements sm where sm.org=p.org and sm.product_id=p.id)st on true where p.org=${a.org} and p.code not in ('DEMO-A', 'DEMO-B', 'DEMO-C') order by p.code`,
    ),
    rows(
      db,
      sql`select * from money_accounts where org=${a.org} order by type,name`,
    ),
    rows(
      db,
      sql`select id, customer_id, customer_name, salesman_id, beat_code, beat_name, active from itc_customers where org=${a.org} order by customer_name`,
    ),
  ]);
  return c.json({ salesmen, products, accounts, customers });
});
app.post("/api/v1/salesmen", async (c) => {
  const a = c.get("actor"),
    p = salesmanSchema.parse(await c.req.json());
  if (a.role !== "owner")
    ensure(
      p.creditLimit === null,
      "Only owner sets credit limits",
      "FORBIDDEN",
      403,
    );
  const result = await db.transaction(async (t) => {
    await lock(t, a.org);
    const routeVal =
      ((p.details as Record<string, string>)?.route ?? "Retail").trim() ||
      "Retail";
    const [r] = await rows(
      t,
      sql`insert into salesmen(org,code,name,active,credit_limit,route,details) values(${a.org},${p.code},${p.name},${p.active},${p.creditLimit},${routeVal},${JSON.stringify(p.details)}::jsonb) returning *`,
    );
    if (routeVal === "Direct to Customers") {
      await ensureDirectRouteAccounts(t, a.org, String(r.id), p.name);
    }
    await auditEvent(t, a, "salesman_created", String(r.id), p);
    return r;
  });
  return c.json(result, 201);
});
app.post("/api/v1/products", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = productSchema.parse(await c.req.json());
  ensure(
    D(p.conversion).gt(0) && D(p.basis).gt(0),
    "Conversion and basis must be positive",
  );
  const r = await db.transaction(async (t) => {
    await lock(t, a.org);
    let productId = p.id;
    if (productId) {
      const [existingById] = await rows<{ id: string; code: string }>(
        t,
        sql`select id, code from products where org=${a.org} and id=${productId}`,
      );
      ensure(existingById, "Product not found", "NOT_FOUND", 404);
      if (p.code !== existingById.code) {
        const [conflict] = await rows<{ id: string }>(
          t,
          sql`select id from products where org=${a.org} and code=${p.code} and id != ${productId}`,
        );
        ensure(!conflict, `Product code "${p.code}" is already in use`, "CONFLICT", 409);
      }
      await t.execute(
        sql`update products set code=${p.code}, name=${p.name}, barcode=${p.barcode !== undefined ? p.barcode : sql`barcode`}, itc_multiple=${p.itcMultiple !== undefined ? p.itcMultiple : sql`itc_multiple`}, is_focus_brand=${p.isFocusBrand !== undefined ? p.isFocusBrand : sql`is_focus_brand`}, category=${p.category !== undefined ? p.category : sql`category`}, replaces_product_id=${p.replacesProductId !== undefined ? p.replacesProductId : sql`replaces_product_id`}, group_nickname=${p.groupNickname !== undefined ? p.groupNickname : sql`group_nickname`} where org=${a.org} and id=${productId}`,
      );
    } else {
      const [existing] = await rows<{ id: string }>(
        t,
        sql`select id from products where org=${a.org} and code=${p.code}`,
      );
      productId = existing?.id ?? crypto.randomUUID();
      if (!existing)
        await t.execute(
          sql`insert into products(id,org,code,name,barcode,itc_multiple,is_focus_brand,category,replaces_product_id,group_nickname) values(${productId},${a.org},${p.code},${p.name},${p.barcode ?? null},${p.itcMultiple ?? null},${p.isFocusBrand ?? false},${p.category ?? 'CG-01 CIGARETTE'},${p.replacesProductId ?? null},${p.groupNickname ?? null})`,
        );
      else
        await t.execute(
          sql`update products set name=${p.name}, barcode=${p.barcode !== undefined ? p.barcode : sql`barcode`}, itc_multiple=${p.itcMultiple !== undefined ? p.itcMultiple : sql`itc_multiple`}, is_focus_brand=${p.isFocusBrand !== undefined ? p.isFocusBrand : sql`is_focus_brand`}, category=${p.category !== undefined ? p.category : sql`category`}, replaces_product_id=${p.replacesProductId !== undefined ? p.replacesProductId : sql`replaces_product_id`}, group_nickname=${p.groupNickname !== undefined ? p.groupNickname : sql`group_nickname`} where org=${a.org} and id=${productId}`,
        );
    }
    await t.execute(
      sql`insert into product_configurations(org,product_id,effective_date,unit,base_unit,conversion,basis,rate,fractional,confirmed) values(${a.org},${productId},${p.effectiveDate},${p.unit},${p.baseUnit},${p.conversion},${p.basis},${p.rate},${p.fractional},${p.confirmed})`,
    );
    await auditEvent(t, a, "product_configuration", productId, p);
    return { id: productId };
  });
  return c.json(r, 201);
});

app.patch("/api/v1/products/:id/group-nickname", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const productId = id.parse(c.req.param("id"));
  const body = z
    .object({
      groupNickname: z.string().max(120).nullable(),
    })
    .strict()
    .parse(await c.req.json());

  await db.transaction(async (t) => {
    const [existing] = await rows<{ id: string }>(
      t,
      sql`select id from products where org=${a.org} and id=${productId}`,
    );
    ensure(existing, "Product not found", "NOT_FOUND", 404);
    await t.execute(
      sql`update products set group_nickname=${body.groupNickname?.trim() || null} where org=${a.org} and id=${productId}`,
    );
    await auditEvent(t, a, "product_group_nickname", productId, body);
  });

  return c.json({ ok: true });
});
app.post("/api/v1/accounts", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = accountSchema.parse(await c.req.json());
  ensure(
    p.type !== "cash" || !p.allowOverdraft,
    "Physical cash cannot allow overdraft",
  );
  const r = await db.transaction(async (t) => {
    await lock(t, a.org);
    const [r] = await rows(
      t,
      sql`insert into money_accounts(org,name,type,holder,allow_overdraft) values(${a.org},${p.name},${p.type},${p.holder},${p.allowOverdraft}) returning *`,
    );
    await auditEvent(t, a, "account_created", String(r.id), p);
    return r;
  });
  return c.json(r, 201);
});

app.patch("/api/v1/products/:id/group-nickname", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const productId = id.parse(c.req.param("id"));
  const body = z
    .object({
      groupNickname: z.string().max(120).nullable(),
    })
    .strict()
    .parse(await c.req.json());

  await db.transaction(async (t) => {
    const [existing] = await rows<{ id: string }>(
      t,
      sql`select id from products where org=${a.org} and id=${productId}`,
    );
    ensure(existing, "Product not found", "NOT_FOUND", 404);
    await t.execute(
      sql`update products set group_nickname=${body.groupNickname?.trim() || null} where org=${a.org} and id=${productId}`,
    );
    await auditEvent(t, a, "product_group_nickname", productId, body);
  });

  return c.json({ ok: true });
});
app.patch("/api/v1/masters/:type/:id", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const type = z
    .enum(["salesmen", "products", "money_accounts"])
    .parse(c.req.param("type")),
    recordId = id.parse(c.req.param("id"));
  const p = z
    .object({ active: z.boolean() })
    .strict()
    .parse(await c.req.json());
  const result = await db.transaction(async (t) => {
    await lock(t, a.org);
    if (type === "money_accounts" && !p.active)
      ensure(
        D(await balance(t, a.org, "money:" + recordId)).isZero(),
        "Transfer or correct the remaining book money before deactivating this account",
      );
    const [r] = await rows(
      t,
      sql`update ${sql.identifier(type)} set active=${p.active} where org=${a.org} and id=${recordId} returning id`,
    );
    ensure(r, "Record not found", "NOT_FOUND", 404);
    await auditEvent(t, a, "deactivate", recordId, p);
    return r;
  });
  return c.json(result);
});
app.patch("/api/v1/products/:id/focus", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const productId = id.parse(c.req.param("id"));
  const p = z.object({ isFocusBrand: z.boolean() }).parse(await c.req.json());
  const [updated] = await rows(
    db,
    sql`update products set is_focus_brand=${p.isFocusBrand} where org=${a.org} and id=${productId} returning id, code, name, is_focus_brand`,
  );
  ensure(updated, "Product not found", "NOT_FOUND", 404);
  await db.transaction((t) => auditEvent(t, a, "product_focus_toggle", productId, p));
  return c.json(updated);
});
app.patch("/api/v1/products/:id/barcode", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const productId = id.parse(c.req.param("id"));
  const p = z.object({ barcode: z.string().max(500).nullable() }).parse(await c.req.json());
  const [updated] = await rows(
    db,
    sql`update products set barcode=${p.barcode} where org=${a.org} and id=${productId} returning id, code, name, barcode`,
  );
  ensure(updated, "Product not found", "NOT_FOUND", 404);
  await db.transaction((t) => auditEvent(t, a, "product_barcode_update", productId, p));
  return c.json(updated);
});
app.patch("/api/v1/members/:id", async (c) => {
  const a = c.get("actor");
  owner(a);
  const p = z
    .object({
      active: z.boolean(),
      verifyOnline: z.boolean(),
      editBillPrices: z.boolean().optional(),
      applyBillDiscounts: z.boolean().optional(),
    })
    .strict()
    .parse(await c.req.json());
  const userId = c.req.param("id");
  ensure(userId !== a.id, "Cannot revoke your own owner access");
  await db.transaction(async (t) => {
    await lock(t, a.org);
    const [r] = await rows(
      t,
      sql`update members set active=${p.active},capabilities=capabilities || ${JSON.stringify({ verifyOnline: p.verifyOnline, ...(p.editBillPrices !== undefined ? { editBillPrices: p.editBillPrices } : {}), ...(p.applyBillDiscounts !== undefined ? { applyBillDiscounts: p.applyBillDiscounts } : {}) })}::jsonb where org=${a.org} and user_id=${userId} returning id`,
    );
    ensure(r, "Member not found", "NOT_FOUND", 404);
    if (!p.active)
      await t.execute(sql`delete from session where "userId"=${userId}`);
    await auditEvent(t, a, "permission_change", userId, p);
  });
  return c.json({ id: userId });
});
// Expose explicit reviewed commands only, never arbitrary journal lines.
for (const name of Object.keys(commands) as (keyof typeof commands)[])
  app.post("/api/v1/commands/" + name, async (c) => {
    const input = commands[name].parse(await c.req.json());
    if (name === "bill")
      ensure(
        "expectedQuoteHash" in input && input.expectedQuoteHash,
        "Review the server bill quote before posting",
        "STALE_REVIEW",
        409,
      );
    return c.json(
      await command(
        c.get("actor"),
        name,
        input,
        c.req.header("idempotency-key") ?? "",
        c.req.header("x-draft-id")
          ? {
            draftId: id.parse(c.req.header("x-draft-id")),
            draftVersion: z.coerce
              .number()
              .int()
              .positive()
              .parse(c.req.header("x-draft-version")),
          }
          : {},
      ),
      201,
    );
  });
app.get("/api/v1/dashboard", async (c) =>
  db.transaction(async (t) => {
    await t.execute(
      sql`set transaction isolation level repeatable read read only`,
    );
    const a = c.get("actor"),
      date = dateSchema.parse(c.req.query("asOf") ?? businessDate());
    const [people, accounts, claims, transit, loans, closes, pendingHandovers] =
      await Promise.all([
        rows(
          t,
          sql`with totals as materialized(select j.account,sum(j.debit-j.credit)::numeric(18,2) balance from journal j join documents d on d.id=j.document_id where j.org=${a.org} and j.account like 'trade:%' and d.business_date<=${date}::date group by j.account) select s.id,s.code,s.name,s.active,coalesce(t.balance,0)::numeric(18,2)::text balance from salesmen s left join totals t on t.account='trade:'||s.id::text where s.org=${a.org} order by s.code`,
        ),
        rows(
          t,
          sql`with totals as materialized(select j.account,sum(j.debit-j.credit)::numeric(18,2) balance from journal j join documents d on d.id=j.document_id where j.org=${a.org} and j.account like 'money:%' and d.business_date<=${date}::date group by j.account) select m.*,coalesce(t.balance,0)::numeric(18,2)::text balance from money_accounts m left join totals t on t.account='money:'||m.id::text where m.org=${a.org} order by m.type,m.name`,
        ),
        rows(
          t,
          sql`select p.*,case when p.reference like 'HAMALI:%' then 'Hamali' else coalesce(s.name,fs.name,'Foods') end salesman_name,m.name account_name from receipt_claims p left join salesmen s on s.id=p.salesman_id left join foods_salesmen fs on fs.id=p.foods_salesman_id join money_accounts m on m.id=p.account_id where p.org=${a.org} and p.state='pending' order by p.created_at limit 100`,
        ),
        rows(
          t,
          sql`select j.account,sum(j.debit-j.credit)::numeric(18,2)::text balance from journal j join documents d on d.id=j.document_id where j.org=${a.org} and j.account like 'transit:%' and d.business_date<=${date} group by j.account having sum(j.debit-j.credit)<>0`,
        ),
        rows(
          t,
          sql`select j.account,sum(j.debit-j.credit)::numeric(18,2)::text balance from journal j join documents d on d.id=j.document_id where j.org=${a.org} and (j.account like 'loan:%' or j.account like 'borrowed:%' or j.account like 'staff:%') and d.business_date<=${date} group by j.account`,
        ),
        rows(
          t,
          sql`select c.*,m.name account_name from closes c join money_accounts m on m.id=c.account_id where c.org=${a.org} and c.date=${date} order by c.created_at desc`,
        ),
        rows(
          t,
          sql`
            with direct_salesmen as (
              select id from salesmen
              where org = ${a.org}
                and route = 'Direct to Customers'
            ),
            route_cash_accounts as (
              select
                id,
                name,
                holder,
                details->>'salesmanId' as salesman_id
              from money_accounts
              where org = ${a.org}
                and active = true
                and type = 'cash'
                and coalesce(details->>'isDirectRouteAccount', '') = 'true'
            ),
            cash_account_balances as (
              select
                rca.salesman_id,
                rca.id as account_id,
                rca.name as account_name,
                coalesce(sum(j.debit - j.credit), 0) as bal,
                max(d.created_at) as last_transacted_at
              from route_cash_accounts rca
              left join journal j on j.org = ${a.org} and j.account = 'money:' || rca.id
              left join documents d on d.id = j.document_id
              group by rca.salesman_id, rca.id, rca.name
            ),
            collections as (
              select 
                d.salesman_id,
                sum(d.amount) as amt,
                max(d.created_at) as last_collected_at
              from documents d
              where d.org = ${a.org}
                and d.salesman_id in (select id from direct_salesmen)
                and d.kind = 'receipt'
                and coalesce(d.data->>'method', 'cash') = 'cash'
                and d.data->>'handoverId' is null
                and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true'
                and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%')
                and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
              group by d.salesman_id
            ),
            confirmed as (
              select 
                salesman_id,
                sum(coalesce(accepted_amount, amount)) as amt
              from cash_handovers
              where org = ${a.org} 
                and salesman_id in (select id from direct_salesmen)
                and status = 'confirmed'
              group by salesman_id
            )
            select 
              s.id::text as id,
              s.id as salesman_id,
              s.name as salesman_name,
              s.code as salesman_code,
              greatest((coalesce(c.amt, 0) - coalesce(h.amt, 0)), coalesce(cab.bal, 0))::numeric(18,2)::text as amount,
              'pending' as status,
              'cash' as collection_type,
              cab.account_id as source_account_id,
              cab.account_name as source_account_name,
              ('Route cash collected by ' || s.name || ' awaiting manager confirmation into till') as salesman_note,
              coalesce(cab.last_transacted_at::text, c.last_collected_at::text, now()::text) as created_at,
              ${date}::text as date
            from salesmen s
            join direct_salesmen m on m.id = s.id
            left join cash_account_balances cab on cab.salesman_id = s.id::text
            left join collections c on c.salesman_id = s.id
            left join confirmed h on h.salesman_id = s.id
            where s.org = ${a.org} and s.active = true
              and greatest((coalesce(c.amt, 0) - coalesce(h.amt, 0)), coalesce(cab.bal, 0)) > 0
            union all
            select 
              ('online-' || macc.id)::text as id,
              s.id as salesman_id,
              s.name as salesman_name,
              s.code as salesman_code,
              ob.bal::numeric(18,2)::text as amount,
              'pending' as status,
              'online' as collection_type,
              macc.id as source_account_id,
              macc.name as source_account_name,
              ('Route online collections in ' || macc.name || ' awaiting transfer to manager bank') as salesman_note,
              coalesce(ob.last_transacted_at, now())::text as created_at,
              ${date}::text as date
            from salesmen s
            join direct_salesmen ms on ms.id = s.id
            join money_accounts macc
              on macc.org = ${a.org}
             and macc.active = true
             and macc.type = 'bank'
             and coalesce(macc.details->>'isDirectRouteAccount', '') = 'true'
             and macc.details->>'salesmanId' = s.id::text
            cross join lateral (
              select 
                coalesce(sum(j.debit - j.credit), 0) as bal,
                max(d.created_at) as last_transacted_at
              from journal j
              join documents d on d.id = j.document_id
              where j.org = ${a.org}
                and j.account = 'money:' || macc.id
            ) ob
            where s.org = ${a.org} and s.active = true and ob.bal > 0
            order by amount desc limit 100
          `,
        ),
      ]);
    let due = D(0),
      credit = D(0);
    for (const p of people) {
      const b = D(String(p.balance));
      if (b.gt(0)) due = due.plus(b);
      else credit = credit.minus(b);
    }
    const [summary] = await rows(
      t,
      sql`
        with primary_accounts as (
          select 
            coalesce(
              (select id from money_accounts where org = ${a.org} and active = true and type = 'cash' and (name ilike '%demo manager cash%' or coalesce(details->>'isDirectRouteAccount', '') != 'true') order by case when name ilike '%demo manager cash%' then 0 else 1 end limit 1),
              (select id from money_accounts where org = ${a.org} and active = true and type = 'cash' limit 1)
            ) as manager_cash_id,
            coalesce(
              (select id from money_accounts where org = ${a.org} and active = true and type = 'bank' and (name ilike '%demo receiving bank%' or coalesce(details->>'isDirectRouteAccount', '') != 'true') order by case when name ilike '%demo receiving bank%' then 0 else 1 end limit 1),
              (select id from money_accounts where org = ${a.org} and active = true and type = 'bank' limit 1)
            ) as receiving_bank_id
        ),
        inflows_calc as (
          select
            coalesce(sum(case 
              when j.account = 'money:' || pa.manager_cash_id::text then
                case 
                  when d.kind = 'reversal' then
                    case when exists(
                      select 1 from journal oj 
                      join documents od on od.id = oj.document_id 
                      where oj.document_id = d.reverses 
                        and oj.org = ${a.org} 
                        and oj.account = j.account 
                        and oj.debit > 0
                        and not (
                          od.kind in ('transfer', 'deposit') 
                          and coalesce(od.data->>'sourceId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                          and coalesce(od.data->>'destinationId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                        )
                    ) then -j.credit else 0 end
                  when d.kind in ('transfer', 'deposit') and (
                    coalesce(d.data->>'sourceId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                    and coalesce(d.data->>'destinationId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                  ) then 0
                  else j.debit
                end
              else 0
            end), 0) as cash_inflows,
            coalesce(sum(case 
              when j.account = 'money:' || pa.receiving_bank_id::text then
                case 
                  when d.kind = 'reversal' then
                    case when exists(
                      select 1 from journal oj 
                      join documents od on od.id = oj.document_id 
                      where oj.document_id = d.reverses 
                        and oj.org = ${a.org} 
                        and oj.account = j.account 
                        and oj.debit > 0
                        and not (
                          od.kind in ('transfer', 'deposit') 
                          and coalesce(od.data->>'sourceId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                          and coalesce(od.data->>'destinationId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                        )
                        and not (
                          od.kind = 'resolveDeposit'
                          and exists(select 1 from documents dep where dep.id = (od.data->>'depositId')::uuid and coalesce(dep.data->>'sourceId','') = pa.manager_cash_id::text)
                        )
                    ) then -j.credit else 0 end
                  when d.kind in ('transfer', 'deposit') and (
                    coalesce(d.data->>'sourceId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                    and coalesce(d.data->>'destinationId','') in (pa.manager_cash_id::text, pa.receiving_bank_id::text)
                  ) then 0
                  when d.kind = 'resolveDeposit' and exists(
                    select 1 from documents dep where dep.id = (d.data->>'depositId')::uuid and coalesce(dep.data->>'sourceId','') = pa.manager_cash_id::text
                  ) then 0
                  else j.debit
                end
              else 0
            end), 0) as bank_inflows
          from journal j
          join documents d on d.id = j.document_id
          cross join primary_accounts pa
          where j.org = ${a.org}
            and d.business_date = ${date}::date
            and (
              (pa.manager_cash_id is not null and j.account = 'money:' || pa.manager_cash_id::text)
              or (pa.receiving_bank_id is not null and j.account = 'money:' || pa.receiving_bank_id::text)
            )
        ),
        events as (
          select kind, coalesce(data->>'method','') method, amount, data 
          from documents 
          where org=${a.org} and business_date=${date} and reverses is null 
          union all 
          select o.kind, coalesce(o.data->>'method','') method, -d.amount, o.data 
          from documents d 
          join lateral(select kind, data from documents x where x.id=d.reverses limit 1) o on true 
          where d.org=${a.org} and d.business_date=${date} and d.reverses is not null
        ) 
        select 
          (select (cash_inflows + bank_inflows)::numeric(18,2)::text from inflows_calc) as collections,
          (select cash_inflows::numeric(18,2)::text from inflows_calc) as cash_collections,
          (select bank_inflows::numeric(18,2)::text from inflows_calc) as online_collections,
          (select (cash_inflows + bank_inflows)::numeric(18,2)::text from inflows_calc) as total_inflows,
          (select cash_inflows::numeric(18,2)::text from inflows_calc) as cash_inflows,
          (select bank_inflows::numeric(18,2)::text from inflows_calc) as bank_inflows,
          coalesce(sum(amount) filter(where kind in ('expense','salary')),0)::numeric(18,2)::text expenses,
          coalesce(sum(amount) filter(where kind='loan'),0)::numeric(18,2)::text loans,
          coalesce(sum(amount) filter(where kind in ('expense','salary','loan')),0)::numeric(18,2)::text expenses_and_loans,
          coalesce(sum(amount) filter(where kind='return'),0)::numeric(18,2)::text returns 
        from events
      `,
    );
    const cashSummary = await rows(
      t,
      sql`select m.id,m.name,m.holder,coalesce(sum(j.debit-j.credit) filter(where d.business_date<${date}::date),0)::numeric(18,2)::text opening,coalesce(sum(j.debit) filter(where d.business_date=${date}::date),0)::numeric(18,2)::text inflows,coalesce(sum(j.credit) filter(where d.business_date=${date}::date),0)::numeric(18,2)::text outflows,coalesce(sum(j.debit-j.credit) filter(where d.business_date<=${date}::date),0)::numeric(18,2)::text expected from money_accounts m left join journal j on j.org=m.org and j.account='money:'||m.id::text left join documents d on d.id=j.document_id where m.org=${a.org} and m.type='cash' group by m.id order by m.name`,
    );
    const [period] = await rows<{ closed: boolean }>(
      t,
      sql`select closed from periods where org=${a.org} and date=${date}`,
    );
    const exceptions = await rows(
      t,
      sql`select c.id,c.date::text date,m.name account,c.expected,c.counted,c.difference,c.reason,req.id request_id,req.state request_state from closes c join money_accounts m on m.id=c.account_id and m.org=c.org left join lateral (select r.id,r.state from requests r where r.org=c.org and r.payload->>'command'='settleCloseDifference' and r.payload->'payload'->>'closeId'=c.id::text order by r.created_at desc limit 1) req on true where c.org=${a.org} and c.state='closed' and c.difference<>0 and c.date<=${date} and not exists(select 1 from audit u where u.org=c.org and u.action='close_exception_resolved' and u.target=c.id::text and ((u.data->>'resolution'='recount_confirmed') or (u.data->>'resolution'='linked_correction' and not exists(select 1 from documents r where r.org=c.org and r.reverses=(u.data->>'documentId')::uuid)))) order by c.date,c.created_at limit 100`,
    );
    const [segments] = await rows(
      t,
      sql`with mubashir as (
        select id from salesmen
        where org=${a.org}
          and route = 'Direct to Customers'
      ),
      non_mubashir as (
        select id from salesmen where org=${a.org} and id not in (select id from mubashir)
      ),
      totals as (
        select
          j.account,
          sum(j.debit - j.credit)::numeric(18,2) as balance
        from journal j
        join documents d on d.id = j.document_id
        where j.org=${a.org} and j.account like 'trade:%' and d.business_date <= ${date}::date
        group by j.account
      ),
      dues_calc as (
        select
          coalesce(sum(case when s.id not in (select id from mubashir) and coalesce(t.balance,0) > 0 then t.balance else 0 end), 0)::numeric(18,2) as retail_dues,
          coalesce(sum(case when s.id in (select id from mubashir) and coalesce(t.balance,0) > 0 then t.balance else 0 end), 0)::numeric(18,2) as mubashir_dues,
          coalesce(sum(case when coalesce(t.balance,0) > 0 then t.balance else 0 end), 0)::numeric(18,2) as total_dues
        from salesmen s
        left join totals t on t.account = 'trade:' || s.id::text
        where s.org = ${a.org}
      ),
      today_sales as (
        select
          d.salesman_id,
          case
            when d.kind = 'bill' then d.amount
            when d.kind = 'return' then -d.amount
            else 0
          end as net_amount
        from documents d
        where d.org = ${a.org}
          and d.business_date = ${date}::date
          and d.kind in ('bill', 'return')
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
        union all
        select
          orig.salesman_id,
          case
            when orig.kind = 'bill' then -rev.amount
            when orig.kind = 'return' then rev.amount
            else 0
          end as net_amount
        from documents rev
        join documents orig on orig.id = rev.reverses and orig.org = rev.org
        where rev.org = ${a.org}
          and rev.business_date = ${date}::date
          and rev.kind = 'reversal'
          and orig.kind in ('bill', 'return')
          and orig.business_date < ${date}::date
      )
      select
        coalesce(sum(case when d.kind = 'bill' then d.amount else 0 end), 0)::numeric(18,2)::text total_billed,
        coalesce(sum(case when d.kind = 'bill' and d.salesman_id in (select id from non_mubashir) then d.amount else 0 end), 0)::numeric(18,2)::text retail_billed,
        coalesce(sum(case when d.kind = 'bill' and d.salesman_id in (select id from mubashir) then d.amount else 0 end), 0)::numeric(18,2)::text mubashir_billed,
        coalesce(sum(case when d.kind in ('receipt', 'identify') and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true' and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%') then d.amount else 0 end), 0)::numeric(18,2)::text total_collections,
        coalesce(sum(case when d.kind in ('receipt', 'identify') and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true' and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%') and d.salesman_id in (select id from non_mubashir) then d.amount else 0 end), 0)::numeric(18,2)::text retail_collections,
        coalesce(sum(case when d.kind in ('receipt', 'identify') and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true' and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%') and d.salesman_id in (select id from mubashir) then d.amount else 0 end), 0)::numeric(18,2)::text mubashir_collections,
        coalesce((select sum(net_amount) from today_sales), 0)::numeric(18,2)::text today_billed,
        coalesce((select sum(net_amount) from today_sales where salesman_id in (select id from non_mubashir)), 0)::numeric(18,2)::text today_retail_billed,
        coalesce((select sum(net_amount) from today_sales where salesman_id in (select id from mubashir)), 0)::numeric(18,2)::text today_mubashir_billed,
        (select retail_dues::text from dues_calc) as retail_dues,
        (select mubashir_dues::text from dues_calc) as mubashir_dues,
        (select total_dues::text from dues_calc) as total_dues
      from documents d
      where d.org = ${a.org} and d.business_date <= ${date}::date
        and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)`,
    );
    const ownerAlerts =
      a.role === "owner"
        ? await rows(
            t,
            sql`select
                  d.id,
                  d.number,
                  d.kind,
                  d.amount::text,
                  d.reverses,
                  exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) as is_reversed,
                  (coalesce(d.data ->> 'isHandoverConfirmation', 'false') = 'true' or (d.data ? 'reference' and d.data ->> 'reference' like 'Cash handover confirmed%') or (d.data ? 'reference' and d.data ->> 'reference' like 'Route online collection transfer confirmed%')) as is_handover,
                  coalesce(d.data ->> 'method', '') as method,
                  ret_bill.id as return_bill_id,
                  ret_bill.number as return_bill_number,
                  orig.number as original_number,
                  orig.kind as original_kind,
                  orig.business_date::text as original_business_date,
                  case
                    when coalesce(orig.data ->> 'method', '') <> '' then orig.data ->> 'method'
                    when coalesce(case when (orig.data ->> 'bankAmount') ~ '^[0-9]+(\\.[0-9]+)?$' then (orig.data ->> 'bankAmount')::numeric else 0 end, 0) > 0
                      and coalesce(case when (orig.data ->> 'cashAmount') ~ '^[0-9]+(\\.[0-9]+)?$' then (orig.data ->> 'cashAmount')::numeric else 0 end, 0) = 0 then 'online'
                    when coalesce(case when (orig.data ->> 'cashAmount') ~ '^[0-9]+(\\.[0-9]+)?$' then (orig.data ->> 'cashAmount')::numeric else 0 end, 0) > 0
                      and coalesce(case when (orig.data ->> 'bankAmount') ~ '^[0-9]+(\\.[0-9]+)?$' then (orig.data ->> 'bankAmount')::numeric else 0 end, 0) = 0 then 'cash'
                    else ''
                  end as original_method,
                  (coalesce(orig.data ->> 'isHandoverConfirmation', 'false') = 'true' or (orig.data ? 'reference' and orig.data ->> 'reference' like 'Cash handover confirmed%') or (orig.data ? 'reference' and orig.data ->> 'reference' like 'Route online collection transfer confirmed%')) as original_is_handover,
                  u.name as created_by_name,
                  u.email as actor_email,
                  upper(substring(coalesce(u.email, u.name, 'U') from 1 for 1)) as actor_initial,
                  d.created_at::text,
                  case
                    when d.reverses is not null then
                      coalesce(
                        orig_c.customer_name,
                        nullif(trim(orig.data ->> 'customerName'), ''),
                        case
                          when orig.kind in ('receipt', 'identify') and (coalesce(orig.data ->> 'isHandoverConfirmation', 'false') = 'true' or (orig.data ? 'reference' and orig.data ->> 'reference' like 'Cash handover confirmed%'))
                            then coalesce(orig_s.name, orig.data ->> 'salesmanName', 'Salesman')
                          when orig.kind = 'identify' then coalesce(
                            orig_s.name,
                            case
                              when orig_id_s.name is not null and jsonb_typeof(orig.data -> 'assignments') = 'array' and jsonb_array_length(orig.data -> 'assignments') > 1
                                then orig_id_s.name || ' (+' || (jsonb_array_length(orig.data -> 'assignments') - 1)::text || ')'
                              else orig_id_s.name
                            end,
                            '—'
                          )
                          when orig.kind in ('bill', 'receipt', 'return', 'refund') then coalesce(orig_s.name, '—')
                          when orig.kind = 'adjustment' then coalesce(orig_s.name, orig_dest.name, orig.data ->> 'category', 'Adjustment')
                          when orig.kind = 'foods_receipt' then coalesce(orig.data ->> 'foodsSalesman', 'Foods')
                          when orig.kind = 'sony_receipt' then coalesce('Sony (' || nullif(trim(orig.data ->> 'area'), '') || ')', 'Sony Collection')
                          when orig.kind = 'hamali_online' then coalesce(orig.data ->> 'party', 'Hamali Online')
                          when orig.kind = 'hamali_cash' then coalesce(orig.data ->> 'party', 'Hamali Cash')
                          when orig.kind = 'salary' then coalesce(orig.data ->> 'payee', orig.data ->> 'employeeName', 'Staff')
                          when orig.kind = 'employee_receipt' then coalesce(orig.data ->> 'employeeName', orig.data ->> 'payee', 'Staff')
                          when orig.kind = 'expense' then coalesce(orig.data ->> 'category', 'Operating expense')
                          when orig.kind = 'loan' then coalesce(orig.data ->> 'counterparty', '—')
                          when orig.kind = 'repay' then coalesce(orig_loan.data ->> 'counterparty', orig.data ->> 'counterparty', orig_dest.name, 'Loan Repayment')
                          when orig.kind in ('deposit_credit', 'deposit_return', 'unidentified') then coalesce(orig_dest.name, orig.data ->> 'accountName', 'Bank')
                          when orig.kind = 'owner' then coalesce(orig_dest.name, orig.data ->> 'accountName', 'Owner')
                          when orig.kind = 'opening' then coalesce(orig_s.name, orig.data ->> 'counterparty', orig_dest.name, 'Opening Balance')
                          when orig.kind = 'deposit' then coalesce(
                            case when orig_dest.name is not null then 'To: ' || orig_dest.name end,
                            case when orig.data ? 'destinationAccountName' then 'To: ' || (orig.data ->> 'destinationAccountName') end,
                            orig_dest.name,
                            'Bank'
                          )
                          when orig.kind = 'transfer' then coalesce(
                            case
                              when orig_dest.name is not null then 'To: ' || orig_dest.name
                              when orig_src.name is not null then 'From: ' || orig_src.name
                            end,
                            case when orig.data ? 'destinationAccountName' then 'To: ' || (orig.data ->> 'destinationAccountName') end,
                            case when orig.data ? 'sourceAccountName' then 'From: ' || (orig.data ->> 'sourceAccountName') end,
                            'Transfer'
                          )
                          else coalesce(orig_s.name, orig.data ->> 'category', orig.data ->> 'payee', '—')
                        end
                      )
                    when d.kind = 'return' then coalesce(c.customer_name, nullif(trim(d.data ->> 'customerName'), ''), s.name, '—')
                    when d.kind = 'deposit' then coalesce(
                      case when dest_acc.name is not null then 'To: ' || dest_acc.name end,
                      case when d.data ? 'destinationAccountName' then 'To: ' || (d.data ->> 'destinationAccountName') end,
                      'Bank'
                    )
                    when d.kind = 'transfer' then coalesce(
                      case
                        when dest_acc.name is not null then 'To: ' || dest_acc.name
                        when src_acc.name is not null then 'From: ' || src_acc.name
                      end,
                      case when d.data ? 'destinationAccountName' then 'To: ' || (d.data ->> 'destinationAccountName') end,
                      case when d.data ? 'sourceAccountName' then 'From: ' || (d.data ->> 'sourceAccountName') end,
                      'Transfer'
                    )
                    else coalesce(s.name, d.data ->> 'category', d.data ->> 'payee', '—')
                  end as "category",
                  case
                    when d.reverses is not null then
                      case
                        when coalesce(orig_c.customer_name, nullif(trim(orig.data ->> 'customerName'), '')) is not null then orig_s.name
                        when orig.kind in ('receipt', 'identify') and (coalesce(orig.data ->> 'isHandoverConfirmation', 'false') = 'true' or (orig.data ? 'reference' and orig.data ->> 'reference' like 'Cash handover confirmed%'))
                          then 'Cash Handover'
                        when orig.kind in ('transfer', 'deposit') and (orig_src.name is not null or orig.data ? 'sourceAccountName')
                          then 'from ' || coalesce(orig_src.name, orig.data ->> 'sourceAccountName')
                        when orig.kind = 'adjustment' and orig.data ->> 'category' = 'cash_over_short' then 'Cash Over / Short'
                        when orig.kind = 'adjustment' then nullif(trim(orig.data ->> 'category'), '')
                        when orig.kind = 'owner' then coalesce(orig.data ->> 'classification', null)
                        else null
                      end
                    when d.kind = 'return' and coalesce(c.customer_name, nullif(trim(d.data ->> 'customerName'), '')) is not null then s.name
                    when d.kind in ('transfer', 'deposit') and (src_acc.name is not null or d.data ? 'sourceAccountName')
                      then 'from ' || coalesce(src_acc.name, d.data ->> 'sourceAccountName')
                    else null
                  end as "subtext",
                  coalesce(
                    nullif(trim(d.data ->> 'reason'), ''),
                    nullif(trim(d.data ->> 'managerNote'), ''),
                    nullif(trim(d.data ->> 'note'), ''),
                    nullif(trim(d.data ->> 'notes'), ''),
                    nullif(trim(d.data ->> 'remarks'), ''),
                    nullif(trim(d.data ->> 'reference'), ''),
                    nullif(trim(d.data ->> 'paperReference'), '')
                  ) as "note"
                from documents d
                left join documents orig on orig.id = d.reverses and orig.org = d.org
                left join documents ret_bill on ret_bill.org = d.org and d.kind = 'return' and ret_bill.id::text = d.data ->> 'billId'
                left join "user" u on u.id = d.actor
                left join salesmen s on s.id = d.salesman_id and s.org = d.org
                left join itc_customers c on (c.id = d.customer_id or c.id::text = d.data ->> 'customerId') and c.org = d.org
                left join money_accounts src_acc on src_acc.org = d.org and src_acc.id::text = coalesce(d.data ->> 'sourceId', d.data ->> 'sourceAccountId')
                left join money_accounts dest_acc on dest_acc.org = d.org and dest_acc.id::text = coalesce(d.data ->> 'destinationId', d.data ->> 'accountId')
                left join salesmen orig_s on orig_s.id = orig.salesman_id and orig_s.org = orig.org
                left join salesmen orig_id_s on orig.kind = 'identify' and orig_id_s.org = orig.org and jsonb_typeof(orig.data -> 'assignments') = 'array' and orig_id_s.id::text = orig.data -> 'assignments' -> 0 ->> 'salesmanId'
                left join itc_customers orig_c on (orig_c.id = orig.customer_id or orig_c.id::text = orig.data ->> 'customerId') and orig_c.org = orig.org
                left join money_accounts orig_src on orig_src.org = orig.org and orig_src.id::text = coalesce(orig.data ->> 'sourceId', orig.data ->> 'sourceAccountId')
                left join money_accounts orig_dest on orig_dest.org = orig.org and orig_dest.id::text = coalesce(
                  orig.data ->> 'destinationId',
                  orig.data ->> 'accountId',
                  case when orig.kind = 'adjustment' and orig.data ->> 'target' = 'money' then orig.data ->> 'targetId' end
                )
                left join documents orig_loan on orig_loan.org = orig.org and orig.kind = 'repay' and orig_loan.id::text = orig.data ->> 'loanId'
                where d.org = ${a.org}
                  and d.business_date = ${date}::date
                  and (d.reverses is not null or d.kind in ('return', 'transfer', 'deposit'))
                order by d.created_at desc
                limit 100`,
          )
        : [];
    return c.json({
      date,
      refreshedAt: new Date().toISOString(),
      due: money(due),
      credit: money(credit),
      people,
      accounts,
      activity: [],  // unused in frontend — kept for schema compatibility
      claims,
      transit,
      loans,
      closes,
      pendingHandovers,
      summary,
      cashSummary,
      dayClosed: period?.closed ?? false,
      backupStatus: "Not connected",
      exceptions,
      ownerAlerts,
      segments: segments ?? {
        total_billed: "0.00",
        retail_billed: "0.00",
        mubashir_billed: "0.00",
        total_collections: "0.00",
        retail_collections: "0.00",
        mubashir_collections: "0.00",
        today_billed: "0.00",
        today_retail_billed: "0.00",
        today_mubashir_billed: "0.00",
        retail_dues: "0.00",
        mubashir_dues: "0.00",
        total_dues: "0.00",
      },
    });
  }),
);
const page = (value: string | undefined) =>
  Math.max(0, Math.min(100000, Number(value ?? 0) || 0));
app.get("/api/v1/documents", async (c) => {
  const a = c.get("actor"),
    offset = page(c.req.query("offset")),
    limitParam = Math.max(1, Math.min(1000, Number(c.req.query("limit") ?? 50) || 50)),
    search = (c.req.query("search") ?? "").trim().slice(0, 200),
    kind = c.req.query("kind"),
    fromDate = (c.req.query("from") ?? "").trim(),
    toDate = (c.req.query("to") ?? "").trim(),
    salesmanId = c.req.query("salesmanId"),
    excludeSalesmanId = c.req.query("excludeSalesmanId"),
    requireSalesman = c.req.query("requireSalesman") === "true",
    recordFilter = (c.req.query("record") ?? "").trim().slice(0, 100),
    dateSearch = (c.req.query("dateSearch") ?? "").trim().slice(0, 100),
    personFilter = (c.req.query("person") ?? "").trim().slice(0, 100),
    typeFilter = (c.req.query("type") ?? "").trim().slice(0, 100),
    amountFilter = (c.req.query("amount") ?? "").trim().slice(0, 100),
    statusFilter = (c.req.query("status") ?? "").trim().slice(0, 100),
    noteFilter = (c.req.query("note") ?? "").trim().slice(0, 100);

  const conditions = [sql`d.org = ${a.org}`];
  if (salesmanId) {
    conditions.push(sql`d.salesman_id = ${salesmanId}`);
  }
  if (excludeSalesmanId) {
    const excludeIds = excludeSalesmanId
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    if (excludeIds.length > 0) {
      const idList = sql.join(excludeIds.map((x) => sql`${x}::uuid`), sql`, `);
      if (requireSalesman) {
        conditions.push(sql`d.salesman_id is not null and d.salesman_id not in (${idList})`);
      } else {
        conditions.push(sql`(d.salesman_id is null or d.salesman_id not in (${idList}))`);
      }
    } else if (requireSalesman) {
      conditions.push(sql`d.salesman_id is not null`);
    }
  } else if (requireSalesman) {
    conditions.push(sql`d.salesman_id is not null`);
  }
  if (kind) {
    if (kind.includes(",")) {
      const kinds = kind.split(",").map((k) => k.trim());
      conditions.push(
        sql`d.kind in (${sql.join(kinds.map((k) => sql`${k}`), sql`, `)})`,
      );
    } else {
      conditions.push(sql`d.kind = ${kind}`);
    }
  }
  if (fromDate) {
    conditions.push(sql`d.business_date >= ${fromDate}`);
  }
  if (toDate) {
    conditions.push(sql`d.business_date <= ${toDate}`);
  }
  if (search) {
    const s = "%" + search.replace(/[%_\\]/g, "\\$&") + "%";
    conditions.push(
      sql`(d.number ilike ${s} or s.name ilike ${s} or d.data->>'customerName' ilike ${s} or d.data->>'customerRef' ilike ${s} or d.data->>'paperReference' ilike ${s} or d.data->>'reference' ilike ${s} or d.data->>'payee' ilike ${s} or d.data->>'category' ilike ${s} or d.data->>'foodsSalesman' ilike ${s} or d.data->>'foodItems' ilike ${s} or d.data->>'billNo' ilike ${s} or d.data->>'note' ilike ${s} or src_acc.name ilike ${s} or dest_acc.name ilike ${s})`,
    );
  }
  if (recordFilter) {
    const r = "%" + recordFilter.replace(/[%_\\]/g, "\\$&") + "%";
    conditions.push(sql`d.number ilike ${r}`);
  }
  if (dateSearch) {
    const ds = "%" + dateSearch.replace(/[%_\\]/g, "\\$&") + "%";
    conditions.push(
      sql`(to_char(d.business_date, 'YYYY-MM-DD') ilike ${ds} or to_char(d.business_date, 'DD Mon YYYY') ilike ${ds})`,
    );
  }
  if (personFilter) {
    const pf = "%" + personFilter.replace(/[%_\\]/g, "\\$&") + "%";
    conditions.push(
      sql`(s.name ilike ${pf} or d.data->>'customerName' ilike ${pf} or d.data->>'foodsSalesman' ilike ${pf} or d.data->>'payee' ilike ${pf} or d.data->>'counterparty' ilike ${pf} or d.data->>'employeeName' ilike ${pf} or src_acc.name ilike ${pf} or dest_acc.name ilike ${pf})`,
    );
  }
  if (typeFilter) {
    const tf = typeFilter.toLowerCase();
    if (tf === "reversed") {
      conditions.push(sql`exists(select 1 from documents r where r.org=d.org and r.reverses=d.id)`);
    } else if (tf === "receipt_cash") {
      conditions.push(sql`d.kind = 'receipt' and coalesce(d.data->>'method', 'cash') = 'cash'`);
    } else if (tf === "receipt_online") {
      conditions.push(sql`((d.kind = 'receipt' and d.data->>'method' = 'online') or d.kind = 'identify')`);
    } else if (tf === "foods_receipt_cash") {
      conditions.push(sql`d.kind = 'foods_receipt' and coalesce(d.data->>'method', 'cash') = 'cash'`);
    } else if (tf === "foods_receipt_online") {
      conditions.push(sql`d.kind = 'foods_receipt' and d.data->>'method' = 'online'`);
    } else if (tf === "sales_return") {
      conditions.push(sql`d.kind = 'return'`);
    } else if (tf === "bank_deposit") {
      conditions.push(sql`d.kind in ('deposit', 'bank_deposit')`);
    } else if (tf === "cash_transfer") {
      conditions.push(sql`d.kind in ('transfer', 'cash_transfer')`);
    } else {
      conditions.push(sql`d.kind = ${tf}`);
    }
  }
  if (amountFilter) {
    const af = "%" + amountFilter.replace(/[%_\\]/g, "\\$&") + "%";
    conditions.push(sql`d.amount::text ilike ${af}`);
  }
  if (statusFilter) {
    const sf = statusFilter.toLowerCase();
    if (sf.includes("revers")) {
      conditions.push(sql`exists(select 1 from documents r where r.org=d.org and r.reverses=d.id)`);
    } else if (sf.includes("return")) {
      conditions.push(sql`d.kind = 'bill' and exists(select 1 from documents ret where ret.org = d.org and ret.kind = 'return' and (ret.data->>'billId' = d.id::text or exists(select 1 from bill_lines bl where bl.org = d.org and bl.document_id = d.id and bl.id = ret.return_line_id)) and not exists(select 1 from documents rev where rev.org = ret.org and rev.reverses = ret.id))`);
    } else if (sf.includes("settl")) {
      conditions.push(sql`d.kind = 'bill' and coalesce(ap.applied, 0) >= d.amount`);
    } else if (sf.includes("part")) {
      conditions.push(sql`d.kind = 'bill' and coalesce(ap.applied, 0) > 0 and coalesce(ap.applied, 0) < d.amount`);
    } else if (sf.includes("unpaid")) {
      conditions.push(sql`d.kind = 'bill' and coalesce(ap.applied, 0) <= 0`);
    } else if (sf.includes("post")) {
      conditions.push(sql`d.kind <> 'bill' and not exists(select 1 from documents r where r.org=d.org and r.reverses=d.id)`);
    }
  }
  if (noteFilter) {
    const nf = "%" + noteFilter.replace(/[%_\\]/g, "\\$&") + "%";
    conditions.push(
      sql`(d.data->>'note' ilike ${nf} or d.data->>'notes' ilike ${nf} or d.data->>'remarks' ilike ${nf} or d.data->>'reference' ilike ${nf} or d.data->>'reason' ilike ${nf})`,
    );
  }

  const whereClause = sql.join(conditions, sql` and `);

  const result = await rows(
    db,
    sql`
      select 
        d.*,
        u.email as actor_email,
        u.name as actor_name,
        upper(substring(coalesce(u.email, u.name, 'U') from 1 for 1)) as actor_initial,
        coalesce(
          s.name, 
          d.data->>'foodsSalesman', 
          d.data->>'payee', 
          d.data->>'counterparty', 
          d.data->>'employeeName',
          case 
            when d.kind in ('transfer', 'deposit') then 
              coalesce(
                dest_acc.name,
                d.data->>'destinationAccountName',
                d.data->>'bankName',
                d.data->>'accountName',
                src_acc.name,
                d.data->>'sourceAccountName'
              )
          end
        ) salesman_name,
        src_acc.name as source_account_name,
        dest_acc.name as destination_account_name,
        case 
          when dest_acc.type = 'bank' then dest_acc.name 
          when src_acc.type = 'bank' then src_acc.name 
          else coalesce(d.data->>'bankName', dest_acc.name) 
        end as bank_name,
        case 
          when d.kind<>'bill' then null 
          when coalesce(ap.applied,0)>=d.amount then 'Settled' 
          when coalesce(ap.applied,0)>0 then 'Part-paid / credited' 
          else 'Unpaid' 
        end settlement,
        exists(select 1 from documents r where r.org=d.org and r.reverses=d.id) reversed,
        case 
          when d.kind = 'bill' then exists(
            select 1 from documents ret 
            where ret.org = d.org 
              and ret.kind = 'return' 
              and (
                ret.data->>'billId' = d.id::text 
                or exists(
                  select 1 from bill_lines bl 
                  where bl.org = d.org and bl.document_id = d.id and bl.id = ret.return_line_id
                )
              )
              and not exists(select 1 from documents rev where rev.org = ret.org and rev.reverses = ret.id)
          )
          else false 
        end returned,
        coalesce(qty.total_quantity, 0)::text total_quantity,
        coalesce(qty.lines_count, 0)::int lines_count
      from documents d 
      left join "user" u on u.id = d.actor
      left join salesmen s on s.id=d.salesman_id 
      left join money_accounts src_acc on src_acc.org = d.org and src_acc.id::text = coalesce(d.data->>'sourceId', d.data->>'sourceAccountId')
      left join money_accounts dest_acc on dest_acc.org = d.org and dest_acc.id::text = coalesce(d.data->>'destinationId', d.data->>'accountId') 
      left join lateral (
        select sum(x.amount) applied 
        from allocations x 
        join allocation_heads h on h.salesman_id=x.salesman_id and h.generation=x.generation 
        where x.org=d.org and x.charge_id=d.id
      ) ap on true 
      left join lateral (
        select sum(l.quantity) total_quantity, count(l.id) lines_count 
        from bill_lines l 
        where l.org=d.org and l.document_id=d.id
      ) qty on true
      where ${whereClause} 
      order by d.business_date desc, d.created_at desc 
      limit ${limitParam} offset ${offset}
    `,
  );
  return c.json(result);
});
app.post("/api/v1/documents/lines", async (c) => {
  const a = c.get("actor");
  const body = (await c.req.json().catch(() => ({}))) as { documentIds?: unknown };
  const docIds = z.array(z.string().uuid()).safeParse(body.documentIds);
  if (!docIds.success || docIds.data.length === 0) {
    return c.json([]);
  }
  const result = await rows(
    db,
    sql`select 
          l.id,
          l.document_id,
          l.product_id,
          l.quantity,
          l.amount,
          coalesce(sum((ret.data->>'quantity')::numeric), 0)::text returned_quantity,
          l.snapshot,
          d.number document_number,
          d.business_date,
          coalesce(d.data->>'customerName', d.data->>'customerRef', '') customer_name
        from bill_lines l
        join documents d on d.id = l.document_id
        left join documents ret on ret.org = l.org
          and ret.kind = 'return'
          and ret.return_line_id = l.id
          and not exists(select 1 from documents rev where rev.org = ret.org and rev.reverses = ret.id)
        where l.org = ${a.org}
          and d.kind = 'bill'
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
          and l.document_id in (${sql.join(docIds.data.map((did) => sql`${did}`), sql`, `)})
        group by l.id, d.id
        order by d.business_date desc, d.number desc, coalesce((l.snapshot->>'lineOrder')::int, 2147483647) asc, l.id asc`,
  );
  return c.json(result);
});
app.get("/api/v1/documents/:id", async (c) =>
  db.transaction(async (t) => {
    await t.execute(
      sql`set transaction isolation level repeatable read read only`,
    );
    const a = c.get("actor"),
      recordId = id.parse(c.req.param("id"));
    const [d] = await rows(
      t,
      sql`select d.*,
        u.email as actor_email,
        u.name as actor_name,
        upper(substring(coalesce(u.email, u.name, 'U') from 1 for 1)) as actor_initial,
        coalesce(s.phone, s.details->>'phone') salesman_phone,
        fs.phone foods_salesman_phone,
        e.phone employee_phone,
        src_acc.name as source_account_name,
        dest_acc.name as destination_account_name,
        case 
          when dest_acc.type = 'bank' then dest_acc.name 
          when src_acc.type = 'bank' then src_acc.name 
          else coalesce(d.data->>'bankName', dest_acc.name) 
        end as bank_name,
        exists(select 1 from documents r where r.reverses=d.id and r.org=d.org) reversed,
        (select r.id from documents r where r.reverses=d.id and r.org=d.org limit 1) reversal_id,
        (select r.number from documents r where r.reverses=d.id and r.org=d.org limit 1) reversal_number,
        (select orig.number from documents orig where orig.id=d.reverses and orig.org=d.org limit 1) original_number,
        case 
          when d.kind<>'bill' then null 
          when coalesce((select sum(x.amount) from allocations x join allocation_heads h on h.salesman_id=x.salesman_id and h.generation=x.generation where x.org=d.org and x.charge_id=d.id),0)>=d.amount then 'Settled' 
          when coalesce((select sum(x.amount) from allocations x join allocation_heads h on h.salesman_id=x.salesman_id and h.generation=x.generation where x.org=d.org and x.charge_id=d.id),0)>0 then 'Part-paid / credited' 
          else 'Unpaid' 
        end settlement,
        case 
          when d.kind = 'bill' then exists(
            select 1 from documents ret 
            where ret.org = d.org 
              and ret.kind = 'return' 
              and (
                ret.data->>'billId' = d.id::text 
                or exists(
                  select 1 from bill_lines bl 
                  where bl.org = d.org and bl.document_id = d.id and bl.id = ret.return_line_id
                )
              )
              and not exists(select 1 from documents rev where rev.org = ret.org and rev.reverses = ret.id)
          )
          else false 
        end returned
      from documents d
      left join "user" u on u.id = d.actor
      left join salesmen s on s.id = d.salesman_id and s.org = d.org
      left join foods_salesmen fs on fs.id = case when (d.data->>'foodsSalesmanId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (d.data->>'foodsSalesmanId')::uuid else null end and fs.org = d.org
      left join employees e on e.id = case when (d.data->>'employeeId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (d.data->>'employeeId')::uuid else null end and e.org = d.org
      left join money_accounts src_acc on src_acc.org = d.org and src_acc.id::text = coalesce(d.data->>'sourceId', d.data->>'sourceAccountId')
      left join money_accounts dest_acc on dest_acc.org = d.org and dest_acc.id::text = coalesce(d.data->>'destinationId', d.data->>'accountId')
      where d.org=${a.org} and d.id=${recordId}`,
    );
    ensure(d, "Record not found", "NOT_FOUND", 404);
    if (d.kind === "transfer" || d.kind === "deposit") {
      const dRec = (d.data ?? {}) as Record<string, unknown>;
      const srcName = (d as Record<string, unknown>).source_account_name as string | undefined;
      const destName = (d as Record<string, unknown>).destination_account_name as string | undefined;
      d.data = {
        ...dRec,
        sourceAccountName: dRec.sourceAccountName || srcName,
        destinationAccountName: dRec.destinationAccountName || destName,
        bankName: dRec.bankName || destName,
      };
    }
    const [fetchedLines, entries, allocations, attachments] = await Promise.all([
      rows(
        t,
        sql`select l.*,coalesce(sum((ret.data->>'quantity')::numeric),0)::text returned_quantity from bill_lines l left join documents ret on ret.org=l.org and ret.kind='return' and ret.return_line_id = l.id and not exists(select 1 from documents rev where rev.org=ret.org and rev.reverses=ret.id) where l.org=${a.org} and l.document_id=${recordId} group by l.id order by coalesce((l.snapshot->>'lineOrder')::int, 2147483647) asc, l.id asc`,
      ),
      rows(
        t,
        sql`select account,debit,credit from journal where org=${a.org} and document_id=${recordId}`,
      ),
      rows(
        t,
        sql`select x.*,credit.kind credit_kind,credit.number credit_number,coalesce(credit.data->>'customerName','') credit_customer,charge.kind charge_kind,charge.number charge_number,coalesce(charge.data->>'customerName','') charge_customer from allocations x join allocation_heads h on h.salesman_id=x.salesman_id and h.generation=x.generation join documents credit on credit.id=x.credit_id join documents charge on charge.id=x.charge_id where x.org=${a.org} and (x.credit_id=${recordId} or x.charge_id=${recordId})`,
      ),
      rows(
        t,
        sql`select id,mime,size from attachments where org=${a.org} and document_id=${recordId}`,
      ),
    ]);
    let lines = fetchedLines;

    if (d.kind === "return") {
      const data = (d.data ?? {}) as Record<string, unknown>;
      if (data.billId) {
        const [origBill] = await rows<{ number: string; business_date: string; salesman_name: string | null; customer_name: string | null }>(
          t,
          sql`select d.number, d.business_date, s.name salesman_name, c.customer_name from documents d left join salesmen s on s.id=d.salesman_id left join itc_customers c on c.id=d.customer_id where d.org=${a.org} and d.id=${data.billId}`
        );
        if (origBill) {
          d.data = {
            ...data,
            originalBillNumber: origBill.number,
            originalBillDate: origBill.business_date,
            salesmanName: data.salesmanName || origBill.salesman_name,
            customerName: data.customerName || origBill.customer_name,
          };
        }
      }
      if (lines.length === 0 && data.snapshot) {
        lines = [
          {
            id: data.lineId || d.id,
            org: d.org,
            document_id: d.id,
            product_id: (data.snapshot as Record<string, unknown>).id || null,
            quantity: String(data.quantity || "1"),
            amount: d.amount,
            snapshot: data.snapshot,
          },
        ];
      }
    }
    if (d.kind === "receipt") {
      const data = (d.data ?? {}) as Record<string, unknown>;
      if (data.previousBalance === undefined) {
        const custId = d.customer_id || data.customerId;
        let prev = D(0);
        if (custId) {
          const custDocs = await rows<{ id: string; kind: string; amount: string; created_at: string; business_date: string }>(
            t,
            sql`select d.id, d.kind, d.amount::text, d.created_at::text, d.business_date::text from documents d left join documents orig on orig.id::text = d.data->>'billId' and orig.org = d.org where d.org=${a.org} and coalesce(d.customer_id, orig.customer_id) = ${custId}::uuid and d.kind in ('bill', 'receipt', 'return') and not exists(select 1 from documents rev where rev.org = ${a.org} and rev.reverses = d.id) order by d.business_date asc, d.created_at asc, case when d.kind in ('opening', 'bill') then 1 when d.kind = 'return' then 2 else 3 end asc, d.id asc`,
          );
          for (const cd of custDocs) {
            if (cd.id === d.id) break;
            if (cd.kind === "bill") prev = prev.plus(cd.amount);
            else prev = prev.minus(cd.amount);
          }
        } else if (d.salesman_id) {
          const [prevRow] = await rows<{ bal: string }>(
            t,
            sql`select coalesce(sum(j.debit - j.credit), 0)::text bal 
                from journal j 
                join documents doc on doc.id = j.document_id 
                where j.org=${a.org} 
                  and j.account=${"trade:" + d.salesman_id} 
                  and not exists(select 1 from documents rev where rev.org=${a.org} and rev.reverses=doc.id) 
                  and (
                    doc.id::text = ${(data.billId as string) || ""}
                    or doc.business_date < ${d.business_date} 
                    or (
                      doc.business_date = ${d.business_date} 
                      and (
                        doc.created_at < ${d.created_at}
                        or (
                          doc.created_at = ${d.created_at}
                          and (
                            case when doc.kind in ('opening', 'bill') then 1 when doc.kind = 'return' then 2 else 3 end
                            <
                            case when ${d.kind} in ('opening', 'bill') then 1 when ${d.kind} = 'return' then 2 else 3 end
                            or (
                              (case when doc.kind in ('opening', 'bill') then 1 when doc.kind = 'return' then 2 else 3 end)
                              =
                              (case when ${d.kind} in ('opening', 'bill') then 1 when ${d.kind} = 'return' then 2 else 3 end)
                              and doc.id < ${d.id}
                            )
                          )
                        )
                      )
                    )
                  )`,
          );
          prev = D(prevRow?.bal || "0");
        }
        const currentRcv = D(String(d.amount ?? "0"));
        const outstanding = prev.minus(currentRcv);
        d.data = {
          ...data,
          previousBalance: money(prev),
          currentAmountReceived: money(currentRcv),
          overallOutstanding: money(outstanding),
        };
      }
    }
    const shareToken = getDocumentShareToken(String(d.id));
    const childReceipts = d.kind === "bill"
      ? await rows<{
        id: string;
        number: string;
        kind: string;
        amount: string;
        method: string;
        is_reversed: boolean;
        reversal_id: string | null;
        reversal_number: string | null;
        business_date: string;
        created_at: string;
      }>(
        t,
        sql`
            select 
              r.id,
              r.number,
              r.kind,
              r.amount::text,
              coalesce(r.data->>'method', 'cash') as method,
              exists(select 1 from documents rev where rev.org = r.org and rev.reverses = r.id) as is_reversed,
              (select rev.id from documents rev where rev.org = r.org and rev.reverses = r.id limit 1) as reversal_id,
              (select rev.number from documents rev where rev.org = r.org and rev.reverses = r.id limit 1) as reversal_number,
              r.business_date::text as business_date,
              r.created_at::text as created_at
            from documents r
            where r.org = ${a.org}
              and r.kind = 'receipt'
              and r.data->>'billId' = ${recordId}
            order by r.created_at asc, r.number asc
          `,
      )
      : [];
    const openClaims = d.salesman_id
      ? await rows(
        t,
        sql`select id, amount, actual_date, reference, state from receipt_claims where org=${a.org} and salesman_id=${d.salesman_id} and state = 'pending' order by actual_date desc`,
      )
      : ((d.data as Record<string, unknown> | null)?.foodsSalesmanId
        ? await rows(
          t,
          sql`select id, amount, actual_date, reference, state from receipt_claims where org=${a.org} and foods_salesman_id=${(d.data as Record<string, unknown>).foodsSalesmanId as string} and state = 'pending' order by actual_date desc`,
        )
        : []);
    return c.json({ ...d, shareToken, lines, entries, allocations, attachments, openClaims, childReceipts });
  }),
);
app.get("/api/v1/statements/:id", async (c) =>
  db.transaction(async (t) => {
    await t.execute(
      sql`set transaction isolation level repeatable read read only`,
    );
    const a = c.get("actor"),
      salesmanId = id.parse(c.req.param("id")),
      from = dateSchema.parse(c.req.query("from") ?? "2000-01-01"),
      to = dateSchema.parse(c.req.query("to") ?? businessDate());
    ensure(from <= to, "Invalid date range");
    const [s] = await rows(
      t,
      sql`select * from salesmen where org=${a.org} and id=${salesmanId}`,
    );
    ensure(s, "Record not found", "NOT_FOUND", 404);
    const [opening] = await rows<{ amount: string }>(
      t,
      sql`select coalesce(sum(j.debit-j.credit),0)::numeric(18,2)::text amount from journal j join documents d on d.id=j.document_id where j.org=${a.org} and j.account=${"trade:" + salesmanId} and d.business_date<${from}`,
    );
    const result = await rows(
      t,
      sql`select d.id,d.number,d.kind,d.business_date::text date,d.created_at::text created_at,d.actual_date::text actual_date,d.data,sum(j.debit)::text debit,sum(j.credit)::text credit,u.email as actor_email,upper(substring(coalesce(u.email, u.name, 'U') from 1 for 1)) as actor_initial from documents d join journal j on j.document_id=d.id left join "user" u on u.id=d.actor where j.org=${a.org} and j.account=${"trade:" + salesmanId} and d.business_date between ${from} and ${to} group by d.id, u.email, u.name order by d.business_date,d.created_at,d.id limit 1001`,
    );
    ensure(
      result.length <= 1000,
      "Narrow the date range to 1,000 statement entries",
    );
    let running = D(opening.amount);
    const entries = result.map((r) => {
      running = running.plus(String(r.debit)).minus(String(r.credit));
      return { ...r, balance: money(running) };
    });
    const pending = await rows(
      t,
      sql`select id,amount,state,actual_date,reference from receipt_claims where org=${a.org} and salesman_id=${salesmanId} and state<>'confirmed'`,
    );
    return c.json({
      salesman: s,
      from,
      to,
      opening: opening.amount,
      ending: money(running),
      entries,
      pending,
    });
  }),
);
app.get("/api/v1/audit", async (c) => {
  const a = c.get("actor");
  owner(a);
  return c.json(
    await rows(
      db,
      sql`select x.*,u.name actor_name,d.id document_id,coalesce(d.number,s.name,x.target) record_label,coalesce(x.data->>'reason',x.data->>'note','') reason from audit x left join "user" u on u.id=x.actor left join documents d on d.id::text=x.target and d.org=x.org left join salesmen s on s.id::text=x.target and s.org=x.org where x.org=${a.org} order by x.created_at desc limit 100 offset ${page(c.req.query("offset"))}`,
    ),
  );
});
app.get("/api/v1/diagnostics", async (c) => {
  const a = c.get("actor");
  owner(a);
  const unbalanced = await rows(
    db,
    sql`select d.id from documents d left join journal j on j.document_id=d.id where d.org=${a.org} group by d.id having coalesce(sum(j.debit-j.credit),0)<>0 or count(j.id)=0`,
  );
  const overallocated = await rows(
    db,
    sql`select x.credit_id from allocations x join allocation_heads h on h.salesman_id=x.salesman_id and h.generation=x.generation join documents d on d.id=x.credit_id where x.org=${a.org} group by x.credit_id,d.amount having sum(x.amount)>d.amount`,
  );
  return c.json({ unbalanced, overallocated });
});
app.post("/api/v1/drafts", async (c) => {
  const a = c.get("actor");
  const p = z
    .object({
      id: id.nullable().optional(),
      version: z.number().int().nullable().optional(),
      data: z.record(z.string(), z.unknown()),
    })
    .strict()
    .parse(await c.req.json());
  const draftId = p.id && p.id.trim() ? p.id.trim() : undefined;
  const draftVersion = p.version && p.version > 0 ? p.version : undefined;
  let r: { id: string; version: number } | undefined;
  if (draftId) {
    const [updated] = draftVersion
      ? await rows<{ id: string; version: number }>(
        db,
        sql`update drafts set data=${JSON.stringify(p.data)}::jsonb,version=version+1,actor=${a.id} where id=${draftId} and org=${a.org} and version=${draftVersion} returning id,version`,
      )
      : await rows<{ id: string; version: number }>(
        db,
        sql`update drafts set data=${JSON.stringify(p.data)}::jsonb,version=version+1,actor=${a.id} where id=${draftId} and org=${a.org} returning id,version`,
      );
    if (updated) {
      r = updated;
    } else {
      const [existing] = await rows<{ id: string; version: number }>(
        db,
        sql`select id, version from drafts where id=${draftId} and org=${a.org}`,
      );
      if (existing) {
        const [forced] = await rows<{ id: string; version: number }>(
          db,
          sql`update drafts set data=${JSON.stringify(p.data)}::jsonb,version=version+1,actor=${a.id} where id=${draftId} and org=${a.org} returning id,version`,
        );
        r = forced;
      } else {
        const [inserted] = await rows<{ id: string; version: number }>(
          db,
          sql`insert into drafts(org,actor,data) values(${a.org},${a.id},${JSON.stringify(p.data)}::jsonb) returning id,version`,
        );
        r = inserted;
      }
    }
  } else {
    const [inserted] = await rows<{ id: string; version: number }>(
      db,
      sql`insert into drafts(org,actor,data) values(${a.org},${a.id},${JSON.stringify(p.data)}::jsonb) returning id,version`,
    );
    r = inserted;
  }
  ensure(r, "Could not save draft", "DRAFT_ERROR", 500);
  return c.json(r);
});
app.get("/api/v1/drafts", async (c) => {
  const a = c.get("actor");
  return c.json(
    await rows(
      db,
      sql`select * from drafts where org=${a.org} and actor=${a.id} order by created_at desc limit 50`,
    ),
  );
});
app.get("/api/v1/drafts/:id", async (c) => {
  const a = c.get("actor");
  const draftId = id.parse(c.req.param("id"));
  const [draft] = await rows(
    db,
    sql`select * from drafts where id=${draftId} and org=${a.org} and actor=${a.id}`,
  );
  if (!draft) {
    return c.json({ code: "NOT_FOUND", message: "Draft not found" }, 404);
  }
  return c.json(draft);
});
app.delete("/api/v1/drafts/:id", async (c) => {
  const a = c.get("actor");
  const draftId = id.parse(c.req.param("id"));
  await db.execute(
    sql`delete from drafts where id=${draftId} and org=${a.org} and actor=${a.id}`,
  );
  return c.json({ ok: true });
});
app.post("/api/v1/requests", async (c) => {
  const a = c.get("actor");
  const p = z
    .object({
      command: z.enum(Object.keys(commands) as [string, ...string[]]),
      payload: z.record(z.string(), z.unknown()),
      reason: z.string().min(3),
    })
    .strict()
    .parse(await c.req.json());
  const schema = commands[p.command as keyof typeof commands];
  const payload = schema.parse(p.payload);
  if (p.command === "bill")
    ensure(
      "expectedQuoteHash" in payload && payload.expectedQuoteHash,
      "Review the bill quote before requesting approval",
      "STALE_REVIEW",
      409,
    );
  const [r] = await rows(
    db,
    sql`insert into requests(org,actor,payload,reason) values(${a.org},${a.id},${JSON.stringify({ command: p.command, payload })}::jsonb,${p.reason}) returning id`,
  );
  return c.json(r, 201);
});

app.patch("/api/v1/products/:id/group-nickname", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const productId = id.parse(c.req.param("id"));
  const body = z
    .object({
      groupNickname: z.string().max(120).nullable(),
    })
    .strict()
    .parse(await c.req.json());

  await db.transaction(async (t) => {
    const [existing] = await rows<{ id: string }>(
      t,
      sql`select id from products where org=${a.org} and id=${productId}`,
    );
    ensure(existing, "Product not found", "NOT_FOUND", 404);
    await t.execute(
      sql`update products set group_nickname=${body.groupNickname?.trim() || null} where org=${a.org} and id=${productId}`,
    );
    await auditEvent(t, a, "product_group_nickname", productId, body);
  });

  return c.json({ ok: true });
});
app.get("/api/v1/requests", async (c) => {
  const a = c.get("actor");
  return c.json(
    await rows(
      db,
      sql`select * from requests where org=${a.org} order by created_at desc limit 100`,
    ),
  );
});
app.post("/api/v1/attachments/:documentId", async (c) => {
  const a = c.get("actor"),
    documentId = id.parse(c.req.param("documentId"));
  const [d] = await rows(
    db,
    sql`select id from documents where org=${a.org} and id=${documentId}`,
  );
  ensure(d, "Record not found", "NOT_FOUND", 404);
  const form = await c.req.formData(),
    file = form.get("file");
  ensure(file instanceof File, "Select a file");
  ensure(
    file.size <= 10 * 1024 * 1024 && file.size > 0,
    "File must be at most 10 MB",
  );
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = Array.from(bytes.slice(0, 8))
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
  const mime = head.startsWith("255044462d")
    ? "application/pdf"
    : head.startsWith("89504e470d0a1a0a")
      ? "image/png"
      : head.startsWith("ffd8ff")
        ? "image/jpeg"
        : null;
  ensure(
    mime && mime === file.type,
    "Only verified PDF, PNG or JPEG file signatures accepted",
  );
  const key = crypto.randomUUID(),
    dir = resolve(process.env.ATTACHMENT_DIR ?? "private-files");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(resolve(dir, key), bytes, { mode: 0o600, flag: "wx" });
  const r = await db.transaction(async (t) => {
    await lock(t, a.org);
    const [r] = await rows(
      t,
      sql`insert into attachments(org,document_id,key,mime,size,hash,actor) values(${a.org},${documentId},${key},${mime},${file.size},${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")},${a.id}) returning id`,
    );
    await auditEvent(t, a, "attach", String(r.id), { documentId });
    return r;
  });
  return c.json({ ...r, scanStatus: "Not configured" }, 201);
});
app.get("/api/v1/attachments/:id", async (c) => {
  const a = c.get("actor"),
    attachmentId = id.parse(c.req.param("id"));
  const [r] = await rows<{ key: string; mime: string }>(
    db,
    sql`select key,mime from attachments where org=${a.org} and id=${attachmentId}`,
  );
  ensure(r, "Attachment not found", "NOT_FOUND", 404);
  c.header("Cache-Control", "no-store");
  c.header("Content-Type", r.mime);
  c.header("Content-Disposition", 'attachment; filename="evidence"');
  return c.body(
    await Bun.file(
      resolve(process.env.ATTACHMENT_DIR ?? "private-files", r.key),
    ).arrayBuffer(),
  );
});
app.get("/api/v1/export", async (c) => {
  const a = c.get("actor");
  const result = await rows(
    db,
    sql`select number,kind,business_date,amount,salesman_id,data->>'note' note from documents where org=${a.org} order by business_date,created_at limit 10001`,
  );
  ensure(
    result.length <= 10000,
    "Narrow export via report filters before exporting more than 10,000 records",
  );
  await db.transaction((t) =>
    auditEvent(t, a, "export", "documents", { count: result.length }),
  );
  const fields = [
    "number",
    "kind",
    "business_date",
    "amount",
    "salesman_id",
    "note",
  ];
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", 'attachment; filename="ledger.csv"');
  return c.body(
    "\uFEFF" +
    [fields, ...result.map((r) => fields.map((f) => r[f]))]
      .map((r) => r.map(csvCell).join(","))
      .join("\r\n"),
  );
});
app.get("/api/v1/export/itc", async (c) => {
  const a = c.get("actor");
  const fallbackDate = c.req.query("date") ?? businessDate();
  const fromDate = c.req.query("fromDate") ?? fallbackDate;
  const toDate = c.req.query("toDate") ?? fallbackDate;
  const dateLabel = fromDate === toDate ? fromDate : `${fromDate}_to_${toDate}`;
  const selectedBillsParam = c.req.query("bills"); // comma-separated document IDs

  const selectedIds = selectedBillsParam
    ? selectedBillsParam
      .split(",")
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && z.string().uuid().safeParse(s).success)
    : null;

  // 1. Fetch bills for the businessDate (optionally filtered by selectedIds)
  const bills = await rows<{
    id: string;
    number: string;
    salesman_id: string;
    amount: string;
    salesman_name: string;
    salesman_itc_id: string | null;
    salesman_itc_name: string | null;
    beat_code: string | null;
    beat_name: string | null;
    customer_id: string | null;
    customer_name: string | null;
    customer_ref: string | null;
  }>(
    db,
    sql`
      select 
        d.id,
        d.number,
        d.salesman_id,
        d.amount,
        s.name salesman_name,
        s.itc_id salesman_itc_id,
        s.name salesman_itc_name,
        s.beat_code beat_code,
        s.beat_name beat_name,
        d.customer_id::text customer_id,
        d.data->>'customerName' customer_name,
        d.data->>'customerRef' customer_ref
      from documents d
      join salesmen s on s.id = d.salesman_id
      where d.org = ${a.org}
        and d.kind = 'bill'
        and d.business_date >= ${fromDate}
        and d.business_date <= ${toDate}
        and (${selectedIds === null} or d.id in ${selectedIds && selectedIds.length > 0 ? sql`(${sql.join(selectedIds.map((id) => sql`${id}`), sql`, `)})` : sql`(null)`})
        and not exists(select 1 from documents r where r.org = d.org and r.reverses = d.id)
      order by d.created_at asc
    `,
  );

  // 2. Fetch bill lines with product codes and names
  const billLinesList = await rows<{
    id: string;
    document_id: string;
    product_id: string;
    quantity: string;
    amount: string;
    returned_quantity: string;
    product_code: string;
    product_name: string;
    product_category: string | null;
    itc_multiple: string | null;
    is_focus_brand: boolean | null;
    unit: string | null;
  }>(
    db,
    sql`
      select 
        l.id,
        l.document_id,
        l.product_id,
        l.quantity,
        l.amount,
        coalesce(sum((ret.data->>'quantity')::numeric), 0)::text returned_quantity,
        p.code product_code,
        p.name product_name,
        p.category product_category,
        p.itc_multiple,
        p.is_focus_brand,
        c.unit
      from bill_lines l
      join documents d on d.id = l.document_id
      join products p on p.id = l.product_id
      left join documents ret on ret.org = l.org
        and ret.kind = 'return'
        and ret.return_line_id = l.id
        and not exists(select 1 from documents rev where rev.org = ret.org and rev.reverses = ret.id)
      left join lateral (
        select unit from product_configurations cfg
        where cfg.product_id = p.id and cfg.org = p.org
        order by cfg.effective_date desc, cfg.created_at desc
        limit 1
      ) c on true
      where l.org = ${a.org}
        and d.kind = 'bill'
        and d.business_date >= ${fromDate}
        and d.business_date <= ${toDate}
        and (${selectedIds === null} or d.id in ${selectedIds && selectedIds.length > 0 ? sql`(${sql.join(selectedIds.map((id) => sql`${id}`), sql`, `)})` : sql`(null)`})
        and not exists(select 1 from documents r where r.org = d.org and r.reverses = d.id)
      group by l.id, d.id, p.id, c.unit
      order by d.created_at asc, coalesce((l.snapshot->>'lineOrder')::int, 2147483647) asc, l.id asc
    `,
  );

  // Group lines by document_id
  const linesByDoc = new Map<string, typeof billLinesList>();
  for (const line of billLinesList) {
    if (!linesByDoc.has(line.document_id)) {
      linesByDoc.set(line.document_id, []);
    }
    linesByDoc.get(line.document_id)!.push(line);
  }

  // 3. Fetch all active ITC customers for the org
  const customerList = await rows<{
    id: string;
    customer_id: string;
    customer_name: string;
    salesman_itc_id: string;
    salesman_name: string;
    beat_code: string;
    beat_name: string;
    salesman_id: string | null;
    is_gst: boolean;
  }>(
    db,
    sql`
      select 
        c.id,
        c.customer_id,
        c.customer_name,
        coalesce(nullif(c.salesman_itc_id, ''), s.itc_id, '') salesman_itc_id,
        coalesce(nullif(c.salesman_name, ''), s.name, '') salesman_name,
        coalesce(nullif(c.beat_code, ''), s.beat_code, '') beat_code,
        coalesce(nullif(c.beat_name, ''), s.beat_name, '') beat_name,
        c.salesman_id,
        coalesce(c.is_gst, false) is_gst
      from itc_customers c
      left join salesmen s on s.id = c.salesman_id
      where c.org = ${a.org} and c.active = true
      order by c.customer_name asc
    `,
  );

  // Fast lookup map for ITC customers by ID or customer_id code
  const customerByIdOrCode = new Map<string, (typeof customerList)[0]>();
  for (const cust of customerList) {
    customerByIdOrCode.set(cust.id, cust);
    customerByIdOrCode.set(cust.customer_id, cust);
  }

  // Group customers by salesman_id (and fallback by salesman name)
  const customersBySalesman = new Map<string, typeof customerList>();
  for (const cust of customerList) {
    const key = cust.salesman_id ?? cust.salesman_name.replace(/\s+/g, " ").trim().toUpperCase();
    if (!customersBySalesman.has(key)) {
      customersBySalesman.set(key, []);
    }
    customersBySalesman.get(key)!.push(cust);
  }

  // Collect customer IDs already billed across selected bills (or targetDate bills)
  // so spillover avoids customers who already have their own direct bill
  const billedCustomerIdsToday = new Set<string>();
  for (const b of bills) {
    if (b.customer_id) {
      billedCustomerIdsToday.add(String(b.customer_id));
    }
  }

  // Group bills by salesman and customer to consolidate multiple bills for the same customer
  type BillGroup = {
    groupKey: string;
    is_gst: boolean;
    salesman_id: string;
    salesman_name: string;
    salesman_itc_id: string | null;
    salesman_itc_name: string | null;
    beat_code: string | null;
    beat_name: string | null;
    customer_id: string | null;
    customer_name: string | null;
    customer_ref: string | null;
    lines: typeof billLinesList;
  };

  const groupsMap = new Map<string, BillGroup>();
  for (const b of bills) {
    const cust = b.customer_id ? customerByIdOrCode.get(b.customer_id) : undefined;
    const isGstBill = cust?.is_gst === true;

    // Unique key per salesman and customer.
    // For GST bills, separate each GST customer cleanly into its own group.
    // If retail/bulk bill without customer_id, group by salesman alone so multiple retail bills
    // for the same salesman merge into a single consolidated pool instead of splitting.
    const custKey = b.customer_id ? `cust_${b.customer_id}` : `retail_pool`;
    const groupKey = isGstBill ? `gst_${b.salesman_id}__${custKey}` : `${b.salesman_id}__${custKey}`;

    let grp = groupsMap.get(groupKey);
    if (!grp) {
      grp = {
        groupKey,
        is_gst: isGstBill,
        salesman_id: b.salesman_id,
        salesman_name: b.salesman_name,
        salesman_itc_id: b.salesman_itc_id,
        salesman_itc_name: b.salesman_itc_name,
        beat_code: b.beat_code,
        beat_name: b.beat_name,
        customer_id: b.customer_id,
        customer_name: b.customer_name,
        customer_ref: b.customer_ref,
        lines: [],
      };
      groupsMap.set(groupKey, grp);
    }
    const docLines = linesByDoc.get(b.id) ?? [];
    grp.lines.push(...docLines);
  }

  // Track customer IDs used across the export to prevent cross-bill spillover collisions
  const usedCustomerIdsInExport = new Set<string>();

  // Build ITC rows
  // Columns:
  // Customer ID, Customer Name, Salesman ID, Salesman Name, Beat Code, Beat Name, Category, Product Code, Product Desc, UOM (CFC/PAC/BaseUOM), Product Order QTY, Order Reference No, Cust Discount %
  const itcRows: (string | number)[][] = [];

  for (const grp of groupsMap.values()) {
    if (grp.lines.length === 0) continue;

    // Consolidate lines with the same product code within the group
    const mergedLinesMap = new Map<string, {
      product_id: string;
      product_code: string;
      product_name: string;
      category: string;
      totalQty: Decimal;
      totalAmt: Decimal;
      itc_multiple: string | null;
      is_focus_brand: boolean | null;
    }>();

    for (const line of grp.lines) {
      const pCode = String(line.product_code || "").trim();
      const lineQty = D(line.quantity || "0");
      const retQty = D(line.returned_quantity || "0");
      const netQty = Decimal.max(0, lineQty.minus(retQty));
      if (netQty.lte(0)) {
        continue;
      }
      const unitRate = lineQty.gt(0) ? D(line.amount || "0").div(lineQty) : D(0);
      const netAmt = unitRate.times(netQty);

      const existing = mergedLinesMap.get(pCode);
      if (existing) {
        existing.totalQty = existing.totalQty.plus(netQty);
        existing.totalAmt = existing.totalAmt.plus(netAmt);
      } else {
        mergedLinesMap.set(pCode, {
          product_id: line.product_id,
          product_code: line.product_code,
          product_name: line.product_name,
          category: line.product_category || "CG-01 CIGARETTE",
          totalQty: netQty,
          totalAmt: netAmt,
          itc_multiple: line.itc_multiple,
          is_focus_brand: line.is_focus_brand,
        });
      }
    }

    const consolidatedLines = Array.from(mergedLinesMap.values());
    if (consolidatedLines.length === 0) continue;
    const targetCustomer = grp.customer_id ? customerByIdOrCode.get(grp.customer_id) : undefined;

    // === CASE 1: GST BILL ===
    // GST bills stay clean and un-divided for the GST customer.
    // They are NOT split, NOT capped, and NOT spilled over into other customers.
    if (grp.is_gst && targetCustomer) {
      usedCustomerIdsInExport.add(targetCustomer.customer_id);
      usedCustomerIdsInExport.add(targetCustomer.id);

      for (const line of consolidatedLines) {
        const qty = line.totalQty;
        itcRows.push([
          targetCustomer.customer_id,
          targetCustomer.customer_name,
          targetCustomer.salesman_itc_id || grp.salesman_itc_id || "",
          targetCustomer.salesman_name || grp.salesman_itc_name || grp.salesman_name,
          targetCustomer.beat_code || grp.beat_code || "",
          targetCustomer.beat_name || grp.beat_name || "",
          line.category || "CG-01 CIGARETTE",
          line.product_code,
          line.product_name,
          "BaseUOM",
          qty.isInteger() ? qty.toFixed(0) : qty.toFixed(2),
          "",
          "1.00",
        ]);
      }
      continue;
    }

    // === CASE 2: NON-GST BILL ===
    // Prioritize focus brand products first so first customer receives focus brands first
    const prioritizedLines = [...consolidatedLines].sort((a, b) => {
      const aFocus = a.is_focus_brand === true ? 1 : 0;
      const bFocus = b.is_focus_brand === true ? 1 : 0;
      return bFocus - aFocus;
    });

    // Available customers for this salesman (strictly NON-GST customers)
    const normName = grp.salesman_name.replace(/\s+/g, " ").trim().toUpperCase();
    const salesmanCustomers =
      customersBySalesman.get(grp.salesman_id) ??
      customersBySalesman.get(normName) ??
      customerList; // fallback to any if none matched

    // STRICT RULE: While dividing non-GST bills, do NOT consider GST customers/bills.
    // Only Non-GST customers are candidate recipients for divided non-GST bills.
    let candidateCustomers = salesmanCustomers.filter((c) => !c.is_gst);
    if (candidateCustomers.length === 0) {
      candidateCustomers = customerList.filter((c) => !c.is_gst);
    }
    if (candidateCustomers.length === 0) continue;

    let orderedCustomers: typeof candidateCustomers;

    if (grp.customer_id && targetCustomer && !targetCustomer.is_gst) {
      // Direct Non-GST bill:
      // 1. First assign to that specific Non-GST customer
      // Find spillover customers under the same salesman that are Non-GST,
      // were NOT billed today, and have not been used by spillover in earlier groups of this export
      const unbilledOthers = candidateCustomers.filter(
        (c) =>
          c.customer_id !== targetCustomer.customer_id &&
          c.id !== targetCustomer.id &&
          !c.is_gst &&
          !billedCustomerIdsToday.has(c.customer_id) &&
          !billedCustomerIdsToday.has(c.id) &&
          !usedCustomerIdsInExport.has(c.customer_id) &&
          !usedCustomerIdsInExport.has(c.id),
      );

      // Prioritize same beat first, then other beats
      const sameBeat = unbilledOthers
        .filter((c) => c.beat_code && targetCustomer.beat_code && c.beat_code === targetCustomer.beat_code)
        .sort(() => Math.random() - 0.5);
      const otherBeats = unbilledOthers
        .filter((c) => !targetCustomer.beat_code || c.beat_code !== targetCustomer.beat_code)
        .sort(() => Math.random() - 0.5);

      // Fallback: if all other customers of that salesman were billed, allow candidate unbilled customers
      const spilloverList = [...sameBeat, ...otherBeats];
      if (spilloverList.length > 0) {
        orderedCustomers = [targetCustomer, ...spilloverList];
      } else {
        // If no unbilled customers remaining, fallback to candidateCustomers excluding targetCustomer
        const fallbackOthers = candidateCustomers
          .filter((c) => c.customer_id !== targetCustomer.customer_id && c.id !== targetCustomer.id && !c.is_gst)
          .sort(() => Math.random() - 0.5);
        orderedCustomers = [targetCustomer, ...fallbackOthers];
      }
    } else {
      // Retail / Wholesale bulk bill:
      // 1. Check for CDM / COUNTER WHOLESALE customer for this salesman as the first entry (must be Non-GST)
      const cdmCustomer = candidateCustomers.find((c) => {
        if (c.is_gst) return false;
        const cName = c.customer_name.toUpperCase();
        return cName.includes("CDM") || cName.includes("COUNTER WHOLESALE");
      });

      // 2. Separate remaining Non-GST customers and shuffle them for subsequent random choices
      const otherCustomers = candidateCustomers.filter(
        (c) =>
          (!cdmCustomer || c.id !== cdmCustomer.id) &&
          !c.is_gst &&
          !usedCustomerIdsInExport.has(c.customer_id) &&
          !usedCustomerIdsInExport.has(c.id),
      );
      const shuffledOthers = [...otherCustomers].sort(() => Math.random() - 0.5);

      orderedCustomers = cdmCustomer
        ? [cdmCustomer, ...shuffledOthers]
        : (shuffledOthers.length > 0 ? shuffledOthers : candidateCustomers.filter((c) => !c.is_gst));
    }

    let custIdx = 0;
    let currentCustomer = orderedCustomers[custIdx % orderedCustomers.length];
    if (currentCustomer) {
      usedCustomerIdsInExport.add(currentCustomer.customer_id);
      usedCustomerIdsInExport.add(currentCustomer.id);
    }

    // Cap between 48,000 and 49,000 for Non-GST customers
    const getRandomCap = (_c?: typeof currentCustomer) => D(48000 + Math.floor(Math.random() * 1001));
    let currentCap = getRandomCap(currentCustomer);
    let currentTotal = D(0);

    for (const line of prioritizedLines) {
      const totalLineAmt = line.totalAmt;
      const totalLineQty = line.totalQty;
      const unitRate = totalLineQty.gt(0) ? totalLineAmt.div(totalLineQty) : D(0);
      const isIntegerQty = totalLineQty.isInteger();
      const uom = "BaseUOM";

      // Step multiplier requirements:
      // Uses configured itc_multiple from product master, or defaults:
      // - 3531 -> multiple of 0.4
      // - 3692, 3624, 3757, 3759, 3053, 3752, 3652, 3653, 4546 -> multiple of 0.2
      // - others -> multiple of 0.1 (or 1 if integer quantity)
      const pCode = String(line.product_code || "").trim();
      const dbMultiple = line.itc_multiple ? D(line.itc_multiple) : null;
      const step: Decimal =
        dbMultiple && dbMultiple.gt(0)
          ? dbMultiple
          : pCode === "3531"
            ? D("0.4")
            : [
              "3692",
              "3624",
              "3757",
              "3759",
              "3053",
              "3752",
              "3652",
              "3653",
              "4546",
            ].includes(pCode)
              ? D("0.2")
              : isIntegerQty
                ? D("1")
                : D("0.1");

      let remainingQty = totalLineQty.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      while (remainingQty.gt("0.0001")) {
        // Space available under current customer cap
        const availableSpace = currentCap.minus(currentTotal);

        if (availableSpace.lte(0) && currentTotal.gt(0)) {
          // Current customer is full, move to next customer (randomized others)
          custIdx++;
          currentCustomer = orderedCustomers[custIdx % orderedCustomers.length];
          if (currentCustomer) {
            usedCustomerIdsInExport.add(currentCustomer.customer_id);
            usedCustomerIdsInExport.add(currentCustomer.id);
          }
          currentCap = getRandomCap(currentCustomer);
          currentTotal = D(0);
          continue;
        }

        if (unitRate.lte(0)) {
          // If no price/rate, assign all remaining quantity
          itcRows.push([
            currentCustomer.customer_id,
            currentCustomer.customer_name,
            currentCustomer.salesman_itc_id || grp.salesman_itc_id || "",
            currentCustomer.salesman_name || grp.salesman_itc_name || grp.salesman_name,
            currentCustomer.beat_code || grp.beat_code || "",
            currentCustomer.beat_name || grp.beat_name || "",
            line.category || "CG-01 CIGARETTE",
            line.product_code,
            line.product_name,
            uom,
            remainingQty.isInteger() ? remainingQty.toFixed(0) : remainingQty.toFixed(2),
            "",
            "1.00",
          ]);
          break;
        }

        // How much quantity can fit in availableSpace in multiples of step
        const stepCost = unitRate.times(step);
        const fitSteps = stepCost.gt(0) ? availableSpace.div(stepCost).floor() : D(0);
        const fitQty = fitSteps.times(step).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

        // If even 1 step cannot fit and customer already has items, switch customer
        if (fitQty.lte(0) && currentTotal.gt(0)) {
          custIdx++;
          currentCustomer = orderedCustomers[custIdx % orderedCustomers.length];
          if (currentCustomer) {
            usedCustomerIdsInExport.add(currentCustomer.customer_id);
            usedCustomerIdsInExport.add(currentCustomer.id);
          }
          currentCap = getRandomCap(currentCustomer);
          currentTotal = D(0);
          continue;
        }

        // Allocate at least 1 step if customer is fresh/empty, otherwise cap at fitQty
        let allocQty = Decimal.min(
          remainingQty,
          Decimal.max(step, fitQty),
        ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        // Ensure allocQty does not exceed remainingQty
        if (allocQty.gt(remainingQty)) allocQty = remainingQty;

        const allocAmt = allocQty.times(unitRate);
        currentTotal = currentTotal.plus(allocAmt);
        remainingQty = remainingQty.minus(allocQty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

        itcRows.push([
          currentCustomer.customer_id,
          currentCustomer.customer_name,
          currentCustomer.salesman_itc_id || grp.salesman_itc_id || "",
          currentCustomer.salesman_name || grp.salesman_itc_name || grp.salesman_name,
          currentCustomer.beat_code || grp.beat_code || "",
          currentCustomer.beat_name || grp.beat_name || "",
          line.category || "CG-01 CIGARETTE",
          line.product_code,
          line.product_name,
          uom,
          allocQty.isInteger() ? allocQty.toFixed(0) : allocQty.toFixed(2),
          "",
          "1.00",
        ]);

        if (currentTotal.gte(currentCap)) {
          custIdx++;
          currentCustomer = orderedCustomers[custIdx % orderedCustomers.length];
          if (currentCustomer) {
            usedCustomerIdsInExport.add(currentCustomer.customer_id);
            usedCustomerIdsInExport.add(currentCustomer.id);
          }
          currentCap = getRandomCap(currentCustomer);
          currentTotal = D(0);
        }
      }
    }
  }

  const itcHeaders = [
    "Customer ID",
    "Customer Name",
    "Salesman ID",
    "Salesman Name",
    "Beat Code",
    "Beat Name",
    "Category",
    "Product Code",
    "Product Desc",
    "UOM (CFC/PAC/BaseUOM)",
    "Product Order QTY",
    "Order Reference No",
    "Cust Discount %",
  ];

  await db.transaction((t) =>
    auditEvent(t, a, "export", "itc_excel", {
      fromDate,
      toDate,
      billsCount: bills.length,
      linesCount: itcRows.length,
    }),
  );

  // Generate .xlsx workbook
  const XLSX = await import("xlsx");
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([itcHeaders, ...itcRows]);
  XLSX.utils.book_append_sheet(wb, ws, "ITC_Upload");
  const xlsxBuffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;

  // Format timestamp in Asia/Kolkata timezone: YYYY-MM-DD_HH-mm-ss
  const kolkataNow = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date());

  const getPart = (type: string) => kolkataNow.find((p) => p.type === type)?.value ?? "";
  const timeStr = `${getPart("year")}-${getPart("month")}-${getPart("day")}_${getPart("hour")}-${getPart("minute")}-${getPart("second")}`;

  const xlsxFilename = `ITC_Upload_${dateLabel}_${timeStr}.xlsx`;
  const zipFilename = `ITC_Upload_${dateLabel}_${timeStr}.zip`;

  // In-memory pure JS zip compression (zero OS / /usr/bin/zip dependency)
  const { zipSync } = await import("fflate");
  const zipData = zipSync({
    [xlsxFilename]: new Uint8Array(xlsxBuffer),
  });

  c.header("Content-Type", "application/zip");
  c.header("Content-Disposition", `attachment; filename="${zipFilename}"`);
  return c.body(zipData);
});
app.get("/api/v1/itc/bills", async (c) => {
  const a = c.get("actor");
  const fallbackDate = c.req.query("date") ?? businessDate();
  const fromDate = c.req.query("fromDate") ?? fallbackDate;
  const toDate = c.req.query("toDate") ?? fallbackDate;

  const bills = await rows(
    db,
    sql`
      select 
        d.id,
        d.number,
        d.business_date,
        d.created_at::text created_at,
        d.amount,
        d.salesman_id,
        s.code salesman_code,
        s.name salesman_name,
        s.itc_id salesman_itc_id,
        s.beat_name beat_name,
        d.data->>'note' note,
        d.customer_id::text customer_id,
        d.data->>'customerName' customer_name,
        d.data->>'customerRef' customer_ref,
        coalesce(cust.is_gst, false) is_gst,
        case 
          when coalesce(cust.is_gst, false) = true then 'GST Bill'
          when d.customer_id is not null then 'Direct to Customers'
          else 'Retail'
        end bill_type,
        case 
          when d.kind = 'bill' then exists(
            select 1 from documents ret 
            where ret.org = d.org 
              and ret.kind = 'return' 
              and (
                ret.data->>'billId' = d.id::text 
                or exists(
                  select 1 from bill_lines bl 
                  where bl.org = d.org and bl.document_id = d.id and bl.id = ret.return_line_id
                )
              )
              and not exists(select 1 from documents rev where rev.org = ret.org and rev.reverses = ret.id)
          )
          else false 
        end returned,
        count(l.id)::int as lines_count
      from documents d
      join salesmen s on s.id = d.salesman_id
      left join itc_customers cust on cust.org = d.org and cust.id = d.customer_id
      left join bill_lines l on l.document_id = d.id
      where d.org = ${a.org}
        and d.kind = 'bill'
        and d.business_date >= ${fromDate}
        and d.business_date <= ${toDate}
        and not exists(select 1 from documents r where r.org = d.org and r.reverses = d.id)
      group by d.id, s.id, cust.is_gst
      order by d.created_at asc
    `,
  );
  return c.json(bills);
});
app.get("/api/v1/itc/customers", async (c) => {
  const a = c.get("actor");
  const salesmanId = c.req.query("salesmanId");
  const customers = await rows(
    db,
    sql`
      select 
        c.id, c.customer_id, c.customer_name,
        coalesce(nullif(c.salesman_itc_id, ''), s.itc_id, '') salesman_itc_id,
        coalesce(nullif(c.salesman_name, ''), s.name, '') salesman_name,
        coalesce(nullif(c.beat_code, ''), s.beat_code, '') beat_code,
        coalesce(nullif(c.beat_name, ''), s.beat_name, '') beat_name,
        c.salesman_id, c.active, coalesce(c.is_gst, false) is_gst
      from itc_customers c
      left join salesmen s on s.id = c.salesman_id
      where c.org = ${a.org}
        and (${salesmanId === undefined || salesmanId === ""} or c.salesman_id = ${salesmanId ?? null})
      order by salesman_itc_id, c.customer_name
    `,
  );
  return c.json(customers);
});
app.post("/api/v1/itc/customers", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = z
    .object({
      customerId: z.string().min(1).max(100),
      customerName: z.string().min(1).max(200),
      salesmanId: id,
      beatCode: z.string().default(""),
      beatName: z.string().default(""),
      isGst: z.boolean().default(false),
    })
    .parse(await c.req.json());

  const [salesman] = await rows<{
    id: string;
    name: string;
    details: { itc_id?: string; itc_name?: string; beat_code?: string; beat_name?: string };
  }>(db, sql`select id, name, details from salesmen where org=${a.org} and id=${p.salesmanId}`);

  ensure(salesman, "Salesman not found", "NOT_FOUND", 404);

  const salesmanItcId = salesman.details?.itc_id || salesman.name;
  const salesmanName = salesman.details?.itc_name || salesman.name;
  const beatCode = p.beatCode || salesman.details?.beat_code || "";
  const beatName = p.beatName || salesman.details?.beat_name || "";

  const [newCust] = await rows(
    db,
    sql`
      insert into itc_customers (org, customer_id, customer_name, salesman_itc_id, salesman_name, beat_code, beat_name, salesman_id, is_gst)
      values (${a.org}, ${p.customerId}, ${p.customerName}, ${salesmanItcId}, ${salesmanName}, ${beatCode}, ${beatName}, ${p.salesmanId}, ${p.isGst})
      returning id, customer_id, customer_name, is_gst
    `,
  );

  return c.json(newCust);
});
app.patch("/api/v1/itc/customers/:id", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const custId = id.parse(c.req.param("id"));
  const p = z
    .object({
      customerId: z.string().trim().min(1).max(100).optional(),
      customerName: z.string().min(1).max(200).optional(),
      salesmanId: id.optional(),
      beatCode: z.string().optional(),
      beatName: z.string().optional(),
      isGst: z.boolean().optional(),
      active: z.boolean().optional(),
    })
    .parse(await c.req.json());

  const sets: ReturnType<typeof sql>[] = [];
  if (p.customerId !== undefined) {
    const [dup] = await rows<{ id: string }>(
      db,
      sql`select id from itc_customers where org=${a.org} and customer_id=${p.customerId} and id<>${custId} limit 1`,
    );
    if (dup) {
      return c.json({ error: `Customer ID "${p.customerId}" already exists.` }, 409);
    }
    sets.push(sql`customer_id = ${p.customerId}`);
  }
  if (p.customerName !== undefined) sets.push(sql`customer_name = ${p.customerName}`);
  if (p.salesmanId !== undefined) {
    sets.push(sql`salesman_id = ${p.salesmanId}`);
    const [s] = await rows<{ name: string; itc_id?: string; details?: { itc_id?: string; itc_name?: string } }>(
      db,
      sql`select name, itc_id, details from salesmen where org=${a.org} and id=${p.salesmanId}`,
    );
    if (s) {
      sets.push(sql`salesman_name = ${s.name}`);
      sets.push(sql`salesman_itc_id = ${s.itc_id || s.details?.itc_id || s.name}`);
    }
  }
  if (p.beatCode !== undefined) sets.push(sql`beat_code = ${p.beatCode}`);
  if (p.beatName !== undefined) sets.push(sql`beat_name = ${p.beatName}`);
  if (p.isGst !== undefined) sets.push(sql`is_gst = ${p.isGst}`);
  if (p.active !== undefined) sets.push(sql`active = ${p.active}`);

  if (sets.length > 0) {
    await db.execute(
      sql`update itc_customers set ${sql.join(sets, sql`, `)} where org=${a.org} and id=${custId}`,
    );
  }
  return c.json({ id: custId, ...p });
});
app.get("/api/v1/direct-cig/summary", async (c) => {
  const a = c.get("actor");
  const salesmanId = c.req.query("salesmanId") ?? "";
  const beat = c.req.query("beat") ?? "";
  const date = c.req.query("date") ?? businessDate();
  const search = (c.req.query("search") ?? "").trim().toLowerCase();

  // Operational customer-level projection: legal trade debtors are salesmen (trade:<salesmanId>).
  // Customer balances are operational subledger projections derived from non-reversed customer-tagged documents, returns, and receipts.
  const customerRows = await rows<{
    id: string;
    customer_id: string;
    customer_name: string;
    salesman_itc_id: string;
    salesman_name: string;
    beat_code: string;
    beat_name: string;
    salesman_id: string | null;
    is_gst: boolean;
    billed: string;
    received: string;
    balance: string;
    last_bill_date: string | null;
    last_receipt_date: string | null;
  }>(
    db,
    sql`
      select 
        c.id,
        c.customer_id,
        c.customer_name,
        c.salesman_itc_id,
        c.salesman_name,
        c.beat_code,
        c.beat_name,
        c.salesman_id,
        coalesce(c.is_gst, false) is_gst,
        coalesce(b.billed, 0)::text billed,
        coalesce(r.received, 0)::text received,
        (coalesce(b.billed, 0) - coalesce(ret.returned, 0) - coalesce(r.received, 0))::text balance,
        b.last_bill_date,
        r.last_receipt_date
      from itc_customers c
      left join (
        select 
          d.customer_id as cust_id,
          sum(d.amount::numeric) billed,
          max(d.business_date::text) last_bill_date
        from documents d
        where d.org = ${a.org}
          and d.kind in ('bill', 'opening')
          and d.customer_id is not null
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
        group by d.customer_id
      ) b on b.cust_id = c.id
      left join (
        select 
          coalesce(d.customer_id, orig.customer_id) as cust_id,
          sum(d.amount::numeric) returned
        from documents d
        left join documents orig on orig.id::text = d.data->>'billId' and orig.org = d.org
        where d.org = ${a.org}
          and d.kind = 'return'
          and coalesce(d.customer_id, orig.customer_id) is not null
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
        group by coalesce(d.customer_id, orig.customer_id)
      ) ret on ret.cust_id = c.id
      left join (
        select 
          d.customer_id as cust_id,
          sum(d.amount::numeric) received,
          max(d.business_date::text) last_receipt_date
        from documents d
        where d.org = ${a.org}
          and d.kind in ('receipt', 'identify')
          and d.customer_id is not null
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
        group by d.customer_id
      ) r on r.cust_id = c.id
      where c.org = ${a.org}
        and c.active = true
        and (${salesmanId === ""} or c.salesman_id = ${salesmanId || null})
        and (${beat === ""} or c.beat_code = ${beat} or c.beat_name = ${beat})
      order by (coalesce(b.billed, 0) - coalesce(ret.returned, 0) - coalesce(r.received, 0)) desc, c.customer_name
    `,
  );

  const filtered = search
    ? customerRows.filter(
      (r) =>
        r.customer_name.toLowerCase().includes(search) ||
        r.customer_id.toLowerCase().includes(search) ||
        r.beat_name.toLowerCase().includes(search),
    )
    : customerRows;

  // Compute total billed, total received, total outstanding
  let totalBilled = D(0);
  let totalReceived = D(0);
  let totalBalance = D(0);
  const beatsSet = new Map<string, string>();

  for (const r of customerRows) {
    totalBilled = totalBilled.plus(r.billed);
    totalReceived = totalReceived.plus(r.received);
    totalBalance = totalBalance.plus(r.balance);
    if (r.beat_code || r.beat_name) {
      beatsSet.set(r.beat_code, r.beat_name);
    }
  }

  const beats = Array.from(beatsSet.entries()).map(([code, name]) => ({
    code,
    name,
  }));

  // Direct Cig (Mudashir) product quantities and today stats
  const [docStats] = await rows<{
    today_billed: string;
    today_gross_billed: string;
    today_reversed: string;
    today_returned: string;
    today_received: string;
    today_cash_received: string;
    today_online_received: string;
    total_qty: string;
    today_qty: string;
  }>(
    db,
    sql`
      with direct_docs as (
        select d.*
        from documents d
        where d.org = ${a.org}
          and d.customer_id is not null
          and (${salesmanId === ""} or d.salesman_id = ${salesmanId || null})
      ),
      today_bills as (
        select
          coalesce(sum(amount), 0) as gross_billed,
          coalesce(sum(case when exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then amount else 0 end), 0) as reversed_billed
        from direct_docs d
        where d.kind = 'bill'
          and d.business_date = ${date}::date
      ),
      today_prior_reversals as (
        select coalesce(sum(rev.amount), 0) as prior_reversed
        from documents rev
        join documents orig on orig.id = rev.reverses and orig.org = rev.org
        where rev.org = ${a.org}
          and rev.kind = 'reversal'
          and orig.kind = 'bill'
          and orig.customer_id is not null
          and (${salesmanId === ""} or orig.salesman_id = ${salesmanId || null})
          and rev.business_date = ${date}::date
          and orig.business_date <> ${date}::date
      ),
      today_returns as (
        select
          coalesce(sum(d.amount), 0) as returned_amount,
          coalesce(sum(coalesce((d.data->>'quantity')::numeric, 0)), 0) as returned_qty
        from documents d
        left join documents orig on orig.id::text = d.data->>'billId' and orig.org = d.org
        where d.org = ${a.org}
          and d.kind = 'return'
          and d.business_date = ${date}::date
          and coalesce(d.customer_id, orig.customer_id) is not null
          and (${salesmanId === ""} or coalesce(d.salesman_id, orig.salesman_id) = ${salesmanId || null})
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
      )
      select
        (tb.gross_billed - (tb.reversed_billed + tpr.prior_reversed) - tr.returned_amount)::numeric(18,2)::text as today_billed,
        tb.gross_billed::numeric(18,2)::text as today_gross_billed,
        (tb.reversed_billed + tpr.prior_reversed)::numeric(18,2)::text as today_reversed,
        tr.returned_amount::numeric(18,2)::text as today_returned,
        (
          select coalesce(sum(
            case when d.kind in ('receipt', 'identify')
              and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true'
              and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%')
              and d.business_date = ${date}::date
              and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
            then d.amount else 0 end
          ), 0)::numeric(18,2)::text
          from direct_docs d
        ) as today_received,
        (
          select coalesce(sum(
            case when d.kind = 'receipt'
              and coalesce(d.data->>'method', 'cash') = 'cash'
              and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true'
              and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%')
              and d.business_date = ${date}::date
              and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
            then d.amount else 0 end
          ), 0)::numeric(18,2)::text
          from direct_docs d
        ) as today_cash_received,
        (
          select coalesce(sum(
            case when ((d.kind = 'receipt' and coalesce(d.data->>'method', '') = 'online') or d.kind = 'identify')
              and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true'
              and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%')
              and d.business_date = ${date}::date
              and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
            then d.amount else 0 end
          ), 0)::numeric(18,2)::text
          from direct_docs d
        ) as today_online_received,
        (
          select coalesce(sum(
            case when d.kind = 'bill' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then
              coalesce((
                select sum((elem->>'quantity')::numeric)
                from jsonb_array_elements(
                  case jsonb_typeof(d.data->'lines')
                    when 'array' then d.data->'lines'
                    else '[]'::jsonb
                  end
                ) as elem
              ), 0)
            else 0 end
          ), 0)::numeric(18,2)::text
          from direct_docs d
        ) as total_qty,
        (
          select (
            coalesce(sum(
              case when d.kind = 'bill' and d.business_date = ${date}::date and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then
                coalesce((
                  select sum((elem->>'quantity')::numeric)
                  from jsonb_array_elements(
                    case jsonb_typeof(d.data->'lines')
                      when 'array' then d.data->'lines'
                      else '[]'::jsonb
                    end
                  ) as elem
                ), 0)
              else 0 end
            ), 0) - tr.returned_qty
          )::numeric(18,2)::text
          from direct_docs d
        ) as today_qty
      from today_bills tb
      cross join today_prior_reversals tpr
      cross join today_returns tr
    `,
  );

  // Calculate cash currently in hand with this salesman:
  // Total cash collected from customers minus total cash handed over & confirmed to manager
  let cashInHand = "0.00";
  let onlineInAccount = "0.00";
  let pendingHandoverAmount = "0.00";
  let handoversList: Array<{
    id: string;
    amount: string;
    accepted_amount: string | null;
    date: string;
    status: string;
    salesman_note: string | null;
    manager_note: string | null;
    created_at: string;
    verified_at: string | null;
  }> = [];

  if (salesmanId) {
    const [cashSummary] = await rows<{
      total_cash_collected: string;
      total_cash_confirmed: string;
    }>(
      db,
      sql`
        with collections as (
          select coalesce(sum(d.amount), 0) as amt
          from documents d
          where d.org = ${a.org}
            and d.salesman_id = ${salesmanId}
            and d.kind = 'receipt'
            and coalesce(d.data->>'method', 'cash') = 'cash'
            and d.data->>'handoverId' is null
            and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true'
            and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%')
            and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
        ),
        confirmed_handovers as (
          select coalesce(sum(coalesce(accepted_amount, amount)), 0) as amt
          from cash_handovers
          where org = ${a.org}
            and salesman_id = ${salesmanId}
            and status = 'confirmed'
        )
        select 
          (select amt::numeric(18,2)::text from collections) as total_cash_collected,
          (select amt::numeric(18,2)::text from confirmed_handovers) as total_cash_confirmed
      `,
    );

    const collected = D(cashSummary?.total_cash_collected ?? "0");
    const confirmed = D(cashSummary?.total_cash_confirmed ?? "0");
    const netInHand = collected.minus(confirmed);
    let finalCashInHand = netInHand.gte(0) ? netInHand : D(0);
    const [routeCashAcc] = await rows<{ id: string }>(
      db,
      sql`select id from money_accounts
          where org=${a.org} and active=true and type='cash'
            and details->>'salesmanId' = ${salesmanId}
            and coalesce(details->>'isDirectRouteAccount', '') = 'true'
          limit 1`,
    );
    if (routeCashAcc) {
      const [mcb] = await rows<{ bal: string }>(
        db,
        sql`select coalesce(sum(debit - credit), 0)::text as bal from journal j where j.org=${a.org} and j.account=${'money:' + routeCashAcc.id}`,
      );
      if (mcb && D(mcb.bal).gt(finalCashInHand)) {
        finalCashInHand = D(mcb.bal);
      }
    }
    cashInHand = money(finalCashInHand);
    onlineInAccount = "0.00";
    const [routeBankAcc] = await rows<{ id: string }>(
      db,
      sql`select id from money_accounts
          where org=${a.org} and active=true and type='bank'
            and details->>'salesmanId' = ${salesmanId}
            and coalesce(details->>'isDirectRouteAccount', '') = 'true'
          limit 1`,
    );
    if (routeBankAcc) {
      const [mob] = await rows<{ bal: string }>(
        db,
        sql`select coalesce(sum(debit - credit), 0)::text as bal from journal j where j.org=${a.org} and j.account=${'money:' + routeBankAcc.id}`,
      );
      if (mob && D(mob.bal).gt(0)) {
        onlineInAccount = money(mob.bal);
      }
    }
    pendingHandoverAmount = "0.00";

    handoversList = await rows(
      db,
      sql`
        select 
          h.id, 
          h.amount, 
          h.accepted_amount, 
          h.date::text, 
          h.status, 
          h.salesman_note, 
          h.manager_note, 
          h.created_at::text, 
          h.verified_at::text,
          coalesce(
            m_dest.name,
            d.data->>'accountName',
            case when d.data->>'method' = 'online' then 'Demo receiving bank' else 'Demo manager cash' end
          ) as account_name,
          coalesce(
            m_src.name,
            d.data->>'sourceAccountName',
            case when d.data->>'method' = 'online' then 'Direct to Customers online account' else null end
          ) as source_account_name,
          d.data->>'method' as method
        from cash_handovers h
        left join documents d on d.id = h.document_id
        left join money_accounts m_dest on m_dest.org = h.org and m_dest.id::text = coalesce(d.data->>'accountId', d.data->>'destinationId')
        left join money_accounts m_src on m_src.org = h.org and m_src.id::text = coalesce(d.data->>'sourceAccountId', d.data->>'sourceId')
        where h.org = ${a.org}
          and h.salesman_id = ${salesmanId}
        order by h.created_at desc
        limit 50
      `,
    );
  }

  return c.json({
    customers: filtered,
    stats: {
      totalCustomers: customerRows.length,
      totalBilled: money(totalBilled),
      totalReceived: money(totalReceived),
      totalBalance: money(totalBalance),
      customerDues: money(totalBalance),
      todayBilled: docStats?.today_billed ?? "0.00",
      todayGrossBilled: docStats?.today_gross_billed ?? "0.00",
      todayReversed: docStats?.today_reversed ?? "0.00",
      todayReturned: docStats?.today_returned ?? "0.00",
      todayReceived: docStats?.today_received ?? "0.00",
      todayCashReceived: docStats?.today_cash_received ?? "0.00",
      todayOnlineReceived: docStats?.today_online_received ?? "0.00",
      totalQty: docStats?.total_qty ?? "0",
      todayQty: docStats?.today_qty ?? "0",
      cashInHand,
      onlineInAccount,
      pendingHandoverAmount,
    },
    handovers: handoversList,
    beats,
  });
});

app.get("/api/v1/retail-cig/summary", async (c) => {
  const a = c.get("actor");
  const excludeSalesmanId = c.req.query("excludeSalesmanId") ?? "";
  const excludeIds = excludeSalesmanId
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const excludeFilterSql =
    excludeIds.length > 0
      ? sql`and id not in (${sql.join(excludeIds.map((x) => sql`${x}::uuid`), sql`, `)})`
      : sql``;
  const date = c.req.query("date") ?? businessDate();

  const [totals] = await rows<{
    total_opening: string;
    total_billed: string;
    total_returned: string;
    total_returned_unused?: string;
    total_received: string;
    total_refunded: string;
    today_billed: string;
    today_gross_billed: string;
    today_reversed: string;
    today_returned: string;
    today_received: string;
    today_cash_received: string;
    today_online_received: string;
    total_qty: string;
    today_qty: string;
    total_due: string;
    active_salesmen: string;
  }>(
    db,
    sql`
      with filtered_salesmen as (
        select id from salesmen 
        where org = ${a.org}
          and active = true
          ${excludeFilterSql}
      ),
      salesman_balances as (
        select 
          s.id,
          coalesce(sum(j.debit - j.credit), 0) bal
        from filtered_salesmen s
        left join journal j on j.org = ${a.org} and j.account = 'trade:' || s.id::text
        group by s.id
      ),
      opening_totals as (
        select coalesce(sum(j.debit - j.credit), 0) total_opening
        from journal j
        join documents d on d.id = j.document_id and d.org = j.org
        where j.org = ${a.org}
          and d.kind = 'opening'
          and j.account in (select 'trade:' || id::text from filtered_salesmen)
      ),
      retail_docs as (
        select d.*
        from documents d
        join filtered_salesmen s on s.id = d.salesman_id
        where d.org = ${a.org}
      ),
      today_bills as (
        select
          coalesce(sum(amount), 0) as gross_billed,
          coalesce(sum(case when exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then amount else 0 end), 0) as reversed_billed
        from retail_docs d
        where d.kind = 'bill'
          and d.business_date = ${date}::date
      ),
      today_prior_reversals as (
        select coalesce(sum(rev.amount), 0) as prior_reversed
        from documents rev
        join documents orig on orig.id = rev.reverses and orig.org = rev.org
        where rev.org = ${a.org}
          and rev.kind = 'reversal'
          and orig.kind = 'bill'
          and orig.salesman_id in (select id from filtered_salesmen)
          and rev.business_date = ${date}::date
          and orig.business_date <> ${date}::date
      ),
      today_returns as (
        select
          coalesce(sum(d.amount), 0) as returned_amount,
          coalesce(sum(coalesce((d.data->>'quantity')::numeric, 0)), 0) as returned_qty
        from retail_docs d
        where d.kind = 'return'
          and d.business_date = ${date}::date
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
      ),
      doc_totals as (
        select
          coalesce(sum(case when d.kind = 'bill' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then d.amount else 0 end), 0) total_billed,
          coalesce(sum(case when d.kind = 'return' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then d.amount else 0 end), 0) total_returned,
          coalesce(sum(case when d.kind = 'refund' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then d.amount else 0 end), 0) total_refunded,
          coalesce(sum(case when d.kind in ('receipt', 'identify') and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true' and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%') and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then d.amount else 0 end), 0) total_received,
          coalesce(sum(case when d.kind in ('receipt', 'identify') and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true' and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%') and d.business_date = ${date}::date and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then d.amount else 0 end), 0) today_received,
          coalesce(sum(case when d.kind = 'receipt' and coalesce(d.data->>'method', 'cash') = 'cash' and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true' and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%') and d.business_date = ${date}::date and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then d.amount else 0 end), 0) today_cash_received,
          coalesce(sum(case when ((d.kind = 'receipt' and coalesce(d.data->>'method', '') = 'online') or d.kind = 'identify') and coalesce(d.data->>'isHandoverConfirmation', 'false') != 'true' and not (d.data ? 'reference' and d.data->>'reference' like 'Cash handover confirmed%') and d.business_date = ${date}::date and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then d.amount else 0 end), 0) today_online_received,
          coalesce(sum(
            case when d.kind = 'bill' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then
              coalesce((
                select sum((elem->>'quantity')::numeric)
                from jsonb_array_elements(
                  case jsonb_typeof(d.data->'lines')
                    when 'array' then d.data->'lines'
                    else '[]'::jsonb
                  end
                ) as elem
              ), 0)
            else 0 end
          ), 0) total_qty,
          (
            coalesce(sum(
              case when d.kind = 'bill' and d.business_date = ${date}::date and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id) then
                coalesce((
                  select sum((elem->>'quantity')::numeric)
                  from jsonb_array_elements(
                    case jsonb_typeof(d.data->'lines')
                      when 'array' then d.data->'lines'
                      else '[]'::jsonb
                    end
                  ) as elem
                ), 0)
              else 0 end
            ), 0) - (select returned_qty from today_returns)
          ) today_qty
        from retail_docs d
      )
      select
        (select count(*)::text from filtered_salesmen) active_salesmen,
        (select total_opening::numeric(18,2)::text from opening_totals) total_opening,
        (select total_billed::numeric(18,2)::text from doc_totals) total_billed,
        (select total_returned::numeric(18,2)::text from doc_totals) total_returned,
        (select total_received::numeric(18,2)::text from doc_totals) total_received,
        (select total_refunded::numeric(18,2)::text from doc_totals) total_refunded,
        (tb.gross_billed - (tb.reversed_billed + tpr.prior_reversed) - tr.returned_amount)::numeric(18,2)::text today_billed,
        tb.gross_billed::numeric(18,2)::text today_gross_billed,
        (tb.reversed_billed + tpr.prior_reversed)::numeric(18,2)::text today_reversed,
        tr.returned_amount::numeric(18,2)::text today_returned,
        (select today_received::numeric(18,2)::text from doc_totals) today_received,
        (select today_cash_received::numeric(18,2)::text from doc_totals) today_cash_received,
        (select today_online_received::numeric(18,2)::text from doc_totals) today_online_received,
        (select total_qty::numeric(18,2)::text from doc_totals) total_qty,
        (select today_qty::numeric(18,2)::text from doc_totals) today_qty,
        coalesce((select sum(case when bal > 0 then bal else 0 end) from salesman_balances), 0)::numeric(18,2)::text total_due
      from today_bills tb
      cross join today_prior_reversals tpr
      cross join today_returns tr
    `,
  );

  return c.json({
    activeSalesmen: totals?.active_salesmen ?? "0",
    totalOpening: totals?.total_opening ?? "0.00",
    totalBilled: totals?.total_billed ?? "0.00",
    totalReturned: totals?.total_returned ?? "0.00",
    totalReceived: totals?.total_received ?? "0.00",
    totalRefunded: totals?.total_refunded ?? "0.00",
    customerDues: totals?.total_due ?? "0.00",
    todayBilled: totals?.today_billed ?? "0.00",
    todayGrossBilled: totals?.today_gross_billed ?? "0.00",
    todayReversed: totals?.today_reversed ?? "0.00",
    todayReturned: totals?.today_returned ?? "0.00",
    todayReceived: totals?.today_received ?? "0.00",
    todayCashReceived: totals?.today_cash_received ?? "0.00",
    todayOnlineReceived: totals?.today_online_received ?? "0.00",
    totalQty: totals?.total_qty ?? "0",
    todayQty: totals?.today_qty ?? "0",
  });
});

app.get("/api/v1/direct-cig/statement/:customerId", async (c) => {
  const a = c.get("actor");
  const custId = c.req.param("customerId");

  const [customer] = await rows<{
    id: string;
    customer_id: string;
    customer_name: string;
    beat_code: string;
    beat_name: string;
    salesman_name: string;
    salesman_id: string;
  }>(
    db,
    sql`select id, customer_id, customer_name, beat_code, beat_name, salesman_name, salesman_id from itc_customers where org=${a.org} and id=${custId}`,
  );

  ensure(customer, "Customer not found", "NOT_FOUND", 404);

  const docs = await rows<{
    id: string;
    number: string;
    kind: string;
    reverses_kind: string | null;
    business_date: string;
    amount: string;
    data: Record<string, unknown>;
    created_at: string;
  }>(
    db,
    sql`
      select 
        d.id, 
        d.number, 
        d.kind, 
        rev_orig.kind as reverses_kind,
        d.business_date::text, 
        d.amount::text, 
        d.data, 
        d.created_at::text,
        coalesce(
          m.name,
          d.data->>'accountName',
          case when d.data->>'method' = 'online' then 'Demo receiving bank' when d.data->>'method' = 'cash' then 'Demo manager cash' else null end
        ) as account_name
      from documents d
      left join documents orig on orig.id::text = d.data->>'billId' and orig.org = d.org
      left join documents rev_orig on rev_orig.id = d.reverses and rev_orig.org = d.org
      left join documents rev_orig_bill on rev_orig_bill.id::text = rev_orig.data->>'billId' and rev_orig_bill.org = d.org
      left join money_accounts m on m.org = d.org and m.id::text = coalesce(d.data->>'accountId', d.data->>'destinationId')
      where d.org=${a.org}
        and coalesce(d.customer_id, orig.customer_id, rev_orig.customer_id, rev_orig_bill.customer_id) = ${custId}::uuid
        and d.kind in ('bill', 'opening', 'receipt', 'return', 'reversal')
      order by d.business_date asc, d.created_at asc
    `,
  );

  let runningBalance = D(0);
  const ledger = docs.map((d) => {
    const isDebit =
      d.kind === "reversal"
        ? d.reverses_kind === "receipt" || d.reverses_kind === "return"
        : d.kind === "bill" || d.kind === "opening";
    const debit = isDebit ? d.amount : "0.00";
    const credit = !isDebit ? d.amount : "0.00";
    if (isDebit) runningBalance = runningBalance.plus(d.amount);
    else runningBalance = runningBalance.minus(d.amount);
    const acc = (d as unknown as { account_name?: string }).account_name || String(d.data?.accountName ?? "") || (d.kind === "receipt" ? "Demo manager cash" : "—");
    return {
      id: d.id,
      number: d.number,
      kind: d.kind,
      date: d.business_date,
      created_at: d.created_at,
      debit,
      credit,
      balance: money(runningBalance),
      note: String(d.data?.note ?? d.data?.reason ?? ""),
      account: acc,
      details: d.data,
    };
  });

  const openingDoc = docs.find((d) => d.kind === "opening");
  return c.json({
    customer,
    ledger,
    opening: openingDoc ? openingDoc.amount : "0.00",
    currentBalance: money(runningBalance),
  });
});

app.delete("/api/v1/itc/customers/:id", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const custId = id.parse(c.req.param("id"));
  await db.execute(
    sql`delete from itc_customers where org=${a.org} and id=${custId}`,
  );
  return c.json({ id: custId });
});
app.get("/api/v1/bill-lines", async (c) => {
  const a = c.get("actor"),
    search = (c.req.query("search") ?? "").slice(0, 200);
  return c.json(
    await rows(
      db,
      sql`select l.id,d.number||' · '||(l.snapshot->>'name') label,l.quantity,l.amount from bill_lines l join documents d on d.id=l.document_id where l.org=${a.org} and (${search}='' or d.number ilike ${"%" + search + "%"} or l.snapshot->>'name' ilike ${"%" + search + "%"} or l.snapshot->>'code' ilike ${"%" + search + "%"} or d.data->>'paperReference' ilike ${"%" + search + "%"}) and not exists(select 1 from documents r where r.org=d.org and r.reverses=d.id) order by d.created_at desc limit 200`,
    ),
  );
});
app.post("/api/v1/preview/bill", async (c) =>
  db.transaction(async (t) => {
    await t.execute(
      sql`set transaction isolation level repeatable read read only`,
    );
    const a = c.get("actor"),
      p = commands.bill.parse(await c.req.json());
    const { billLinePricing, billPricingNeedsApproval } =
      await import("./money");
    const [salesman] = await rows<{
      credit_limit: string | null;
      active: boolean;
    }>(
      t,
      sql`select credit_limit,active from salesmen where org=${a.org} and id=${p.salesmanId}`,
    );
    ensure(
      salesman?.active,
      "Select an active salesman in this business",
      "NOT_FOUND",
      404,
    );
    let total = D(0);
    const lines = [];
    for (const l of p.lines) {
      const [config] = await rows<{
        id: string;
        conversion: string;
        basis: string;
        rate: string;
        fractional: boolean;
        confirmed: boolean;
        active: boolean;
        unit: string;
        base_unit: string;
      }>(
        t,
        sql`select c.*,p.active from products p join product_configurations c on c.product_id=p.id and c.org=p.org where p.org=${a.org} and p.id=${l.productId} and c.effective_date<=${p.date} order by c.effective_date desc,c.created_at desc limit 1`,
      );
      ensure(
        config?.confirmed && config.active,
        "Confirm product units and pricing first",
      );
      const pricing = billLinePricing(l, config);
      total = total.plus(pricing.amount);
      lines.push({
        ...l,
        amount: pricing.amount,
        gross: pricing.gross,
        discountAmount: pricing.discount,
        effectiveRate: pricing.rate,
        effectiveBasis: pricing.basis,
        unit: config.unit,
        baseUnit: config.base_unit,
        configurationId: config.id,
      });
    }
    const subtotal = total;
    const rawDiscount = p.discount ? D(p.discount) : D(0);
    ensure(!rawDiscount.isNegative(), "Bill discount cannot be negative");
    ensure(
      total.gt(rawDiscount),
      "Bill discount cannot be greater than or equal to the total bill amount",
    );
    total = total.minus(rawDiscount);
    const salesmanPrevious = await balance(t, a.org, "trade:" + p.salesmanId, p.date);
    const customerPrevious = p.customerId
      ? await customerBalance(t, a.org, p.customerId, p.date)
      : undefined;
    const previous = customerPrevious ?? salesmanPrevious;
    const confirmed = p.receipts
      .reduce((s, r) => s.plus(r.amount), D(0));
    const cashConfirmed = p.receipts
      .filter((r) => r.method === "cash")
      .reduce((s, r) => s.plus(r.amount), D(0));
    const onlineConfirmed = p.receipts
      .filter((r) => r.method === "online")
      .reduce((s, r) => s.plus(r.amount), D(0));
    const pending = D(0);
    const projected = money(D(previous).plus(total).minus(confirmed));
    const openClaims: unknown[] = [];
    return c.json({
      quoteHash: quoteFingerprint(
        p.date,
        p.salesmanId,
        previous,
        money(total),
        salesman.credit_limit,
        lines,
        p.receipts,
        p.discount ? money(p.discount) : "0.00",
      ),
      needsOwnerApproval:
        salesman.credit_limit !== null &&
        D(salesmanPrevious).plus(total).minus(confirmed).gt(salesman.credit_limit),
      lines,
      subtotal: money(subtotal),
      discount: p.discount ? money(p.discount) : "0.00",
      total: money(total),
      previous,
      confirmed: money(confirmed),
      cashConfirmed: money(cashConfirmed),
      onlineConfirmed: money(onlineConfirmed),
      pending: money(pending),
      projected,
      salesmanPrevious,
      salesmanProjected: money(D(salesmanPrevious).plus(total).minus(confirmed)),
      customerPrevious,
      customerProjected: customerPrevious !== undefined ? projected : undefined,
      openClaims,
    });
  }),
);
app.post("/api/v1/requests/:id/approve", async (c) => {
  const a = c.get("actor");
  owner(a);
  const requestId = id.parse(c.req.param("id"));
  const [r] = await rows<{
    payload: { command: keyof typeof commands; payload: unknown };
    state: string;
  }>(
    db,
    sql`select payload,state from requests where org=${a.org} and id=${requestId}`,
  );
  ensure(r, "Request not found", "NOT_FOUND", 404);
  const result = await command(
    a,
    r.payload.command,
    r.payload.payload,
    "approval-" + requestId,
    { requestId },
  );
  return c.json(result);
});
app.post("/api/v1/requests/:id/reject", async (c) => {
  const a = c.get("actor");
  owner(a);
  const requestId = id.parse(c.req.param("id"));
  const body = z
    .object({ reason: z.string().max(2000).optional() })
    .optional()
    .parse(await c.req.json().catch(() => ({})));
  const reason = body?.reason?.trim() ?? "";
  const result = await db.transaction(async (t) => {
    const [r] = await rows<{ id: string; state: string }>(
      t,
      sql`select id,state from requests where org=${a.org} and id=${requestId} for update`,
    );
    ensure(r, "Request not found", "NOT_FOUND", 404);
    ensure(r.state === "pending", "Request is no longer pending");
    await t.execute(
      sql`update requests set state='rejected' where org=${a.org} and id=${requestId}`,
    );
    await auditEvent(t, a, "reject_request", requestId, { reason });
    return { id: requestId, state: "rejected" };
  });
  return c.json(result);
});

app.get("/api/v1/reports/unclosed_check", async (c) => {
  const a = c.get("actor");
  const today = businessDate();

  // Find the most recent date before today that had transactions but is not closed
  const unclosed = await rows<{ date: string; doc_count: string }>(
    db,
    sql`select d.business_date::text as date, count(distinct d.id)::text as doc_count
        from documents d
        left join periods p on p.org = d.org and p.date = d.business_date and p.closed = true
        where d.org = ${a.org}
          and d.business_date < ${today}::date
          and p.id is null
        group by d.business_date
        having count(distinct d.id) > 0
        order by d.business_date desc
        limit 1`,
  );

  if (!unclosed.length) {
    return c.json({ has_unclosed: false });
  }

  const unclosedDate = unclosed[0].date;
  const docCount = Number(unclosed[0].doc_count);

  const [cashBalance] = await rows<{ expected_cash: string }>(
    db,
    sql`select coalesce(sum(j.debit - j.credit), 0)::numeric(18,2)::text as expected_cash
        from journal j
        join documents d on d.id = j.document_id and d.org = j.org
        join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
        where j.org = ${a.org}
          and m.type = 'cash'
          and coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
          and d.business_date <= ${unclosedDate}::date`,
  );

  return c.json({
    has_unclosed: true,
    unclosed_date: unclosedDate,
    doc_count: docCount,
    expected_cash: cashBalance?.expected_cash ?? "0.00",
  });
});

app.get("/api/v1/reports/day_ledger", async (c) => {
  const a = c.get("actor");
  const date = dateSchema.parse(c.req.query("date") ?? businessDate());

  // Check period close status
  const [period] = await rows<{ closed: boolean }>(
    db,
    sql`select closed from periods where org = ${a.org} and date = ${date} and closed = true`,
  );
  const isClosed = !!period?.closed;

  // Closes records if closed
  const closeRecords = await rows<{
    id: string;
    account_id: string;
    account_name: string;
    expected: string;
    counted: string;
    difference: string;
    reason: string;
    created_at: string;
    state: string;
  }>(
    db,
    sql`select c.id, c.account_id, m.name as account_name, c.expected::text, c.counted::text, c.difference::text, c.reason, c.created_at::text, c.state
        from closes c
        join money_accounts m on m.id = c.account_id and m.org = c.org
        where c.org = ${a.org} and c.date = ${date} and c.state = 'closed'
        order by c.created_at desc`,
  );

  // 1. Opening Cash (sum of debit - credit on physical cash accounts before date)
  const [openingCashRow] = await rows<{ opening_cash: string }>(
    db,
    sql`select coalesce(sum(j.debit - j.credit), 0)::numeric(18,2)::text as opening_cash
        from journal j
        join documents d on d.id = j.document_id and d.org = j.org
        join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
        where j.org = ${a.org}
          and m.type = 'cash'
          and coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
          and d.business_date < ${date}::date`,
  );
  const openingCash = openingCashRow?.opening_cash ?? "0.00";

  // 2. Physical Cash movements on date
  const cashMovements = await rows<{
    id: string;
    no: string;
    date: string;
    created_at: string;
    kind: string;
    salesman_id: string | null;
    salesman_name: string | null;
    amount: string;
    data: Row;
    debit: string;
    credit: string;
    account_id: string;
    account_name: string;
  }>(
    db,
    sql`select 
          d.id,
          d.number as "no",
          d.business_date::text as "date",
          d.created_at::text as "created_at",
          d.kind,
          d.salesman_id,
          s.name as "salesman_name",
          d.amount::numeric(18,2)::text as "amount",
          d.data,
          j.debit::numeric(18,2)::text as "debit",
          j.credit::numeric(18,2)::text as "credit",
          m.id as "account_id",
          m.name as "account_name"
        from journal j
        join documents d on d.id = j.document_id and d.org = j.org
        join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        where j.org = ${a.org}
          and m.type = 'cash'
          and coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
          and d.business_date = ${date}::date
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)
          and not exists(select 1 from documents orig where orig.org = d.org and orig.id = d.reverses and orig.business_date = d.business_date)
        order by d.created_at asc`,
  );

  const isNotDirectSalesman = sql`(
    coalesce(s.route, '') != 'Direct to Customers'
  )`;

  const isNotDirectSalesman2 = sql`(
    coalesce(s2.route, '') != 'Direct to Customers'
  )`;

  const isManagerBankAccount = sql`(
    coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
  )`;

  const isRouteMoneyAccount = sql`(
    coalesce(m.details->>'isDirectRouteAccount', '') = 'true'
  )`;

  // 3. Online/Bank Inflows for the date (Manager accounts only; includes Mudashir online handovers; excludes direct-route receipts and same-day reversals)
  const onlineMovements = await rows<{
    id: string;
    no: string;
    date: string;
    created_at: string;
    kind: string;
    salesman_id: string | null;
    salesman_name: string | null;
    amount: string;
    data: Row;
    division: string;
    party: string;
    note: string;
  }>(
    db,
    sql`select 
          d.id,
          d.number as "no",
          d.business_date::text as "date",
          d.created_at::text as "created_at",
          d.kind,
          d.salesman_id,
          s.name as "salesman_name",
          case
            when d.kind in ('foods_receipt', 'sony_receipt') and coalesce((d.data->>'bankAmount')::numeric, 0) > 0
              then (d.data->>'bankAmount')::numeric(18,2)::text
            when d.kind = 'identify'
              then coalesce((
                select sum(j.credit)
                from journal j
                join salesmen s2 on j.account = 'trade:' || s2.id::text and s2.org = j.org
                where j.document_id = d.id
                  and j.org = d.org
                  and j.credit > 0
                  and ${isNotDirectSalesman2}
              ), 0)::numeric(18,2)::text
            when d.kind in ('employee_receipt', 'loan', 'repay', 'transfer')
              then coalesce((
                select sum(j.debit)
                from journal j
                join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
                where j.document_id = d.id
                  and j.org = d.org
                  and m.type = 'bank'
                  and ${isManagerBankAccount}
                  and j.debit > 0
              ), 0)::numeric(18,2)::text
            else d.amount::numeric(18,2)::text
          end as "amount",
          d.data,
          case 
            when d.kind = 'foods_receipt' then 'Foods'
            when d.kind = 'sony_receipt' then 'Sony'
            when d.kind in ('receipt', 'identify', 'transfer') then 'Cigarettes'
            else 'Others'
          end as division,
          case
            when d.kind = 'foods_receipt' then coalesce(d.data->>'foodsSalesman', 'Foods')
            when d.kind = 'sony_receipt' then coalesce('Sony (' || (d.data->>'area') || ')', 'Sony Collection')
            when d.kind = 'identify' then coalesce((
              select string_agg(distinct s2.name, ', ' order by s2.name)
              from journal j
              join salesmen s2 on j.account = 'trade:' || s2.id::text and s2.org = j.org
              where j.document_id = d.id
                and j.org = d.org
                and j.credit > 0
                and ${isNotDirectSalesman2}
            ), coalesce(s.name, d.data->>'salesmanName', 'Salesman'))
            when d.kind = 'receipt' then coalesce(s.name, d.data->>'salesmanName', 'Salesman')
            when d.kind = 'transfer' then coalesce(s.name, d.data->>'salesmanName', 'Direct to Customers Online Handover')
            when d.kind = 'employee_receipt' then coalesce(d.data->>'employeeName', d.data->>'payee', 'Staff recovery')
            when d.kind = 'hamali_online' then coalesce(d.data->>'party', 'Hamali Online')
            when d.kind = 'repay' then coalesce(d.data->>'counterparty', d.data->>'payee', 'Loan / Advance Repaid')
            else coalesce(d.data->>'counterparty', d.data->>'payee', 'Other')
          end as party,
          coalesce(d.data->>'reference', d.data->>'note', 'Online collection') as note
        from documents d
        left join "user" u on u.id = d.actor
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        where d.org = ${a.org}
          and d.business_date = ${date}::date
          and (d.kind != 'receipt' or s.id is null or ${isNotDirectSalesman})
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)
          and not exists(select 1 from documents orig where orig.org = d.org and orig.id = d.reverses and orig.business_date = d.business_date)
          and (
            (d.kind = 'receipt' and coalesce(d.data->>'method', 'cash') = 'online')
            or (d.kind = 'identify' and exists(
              select 1 from journal j
              join salesmen s2 on j.account = 'trade:' || s2.id::text and s2.org = j.org
              where j.document_id = d.id and j.org = d.org and j.credit > 0 and ${isNotDirectSalesman2}
            ))
            or (d.kind = 'foods_receipt' and (coalesce(d.data->>'method', '') = 'online' or coalesce((d.data->>'bankAmount')::numeric, 0) > 0))
            or (d.kind = 'sony_receipt' and (coalesce(d.data->>'method', '') = 'online' or coalesce((d.data->>'bankAmount')::numeric, 0) > 0))
            or d.kind = 'hamali_online'
            or (d.kind in ('employee_receipt', 'loan', 'repay') and exists(
              select 1 from journal j
              join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
              where j.document_id = d.id
                and j.org = d.org
                and m.type = 'bank'
                and ${isManagerBankAccount}
                and j.debit > 0
            ))
            or (
              d.kind = 'transfer'
              and exists(
                select 1 from journal j
                join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
                where j.document_id = d.id
                  and j.org = d.org
                  and m.type = 'bank'
                  and ${isManagerBankAccount}
                  and j.debit > 0
              )
              and (
                (coalesce(d.data->>'method', '') = 'online' and (d.data->>'isHandoverConfirmation' = 'true' or d.salesman_id is not null or d.data->>'salesmanId' is not null))
                or exists(
                  select 1 from journal j
                  join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
                  where j.document_id = d.id
                    and j.org = d.org
                    and m.type = 'bank'
                    and ${isRouteMoneyAccount}
                    and j.credit > 0
                )
              )
            )
          )
        order by d.created_at asc`,
  );

  // 4. Sales & returns movements (excluding voided/reversed documents)
  const billMovements = await rows<{
    id: string;
    no: string;
    created_at: string;
    kind: string;
    salesman_id: string | null;
    salesman_name: string | null;
    amount: string;
    data: Row;
  }>(
    db,
    sql`select 
          d.id,
          d.number as "no",
          d.created_at::text as "created_at",
          d.kind,
          d.salesman_id,
          s.name as "salesman_name",
          d.amount::numeric(18,2)::text as "amount",
          d.data
        from documents d
        left join "user" u on u.id = d.actor
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        where d.org = ${a.org}
          and d.business_date = ${date}::date
          and d.kind in ('bill', 'return')
          and (s.id is null or ${isNotDirectSalesman})
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)
        order by d.created_at asc`,
  );

  // 5. Salesmen daily ledger (trade accounts) + pending online claims per salesman
  const salesmenLedgerRaw = await rows<{
    salesman_id: string;
    salesman_name: string;
    salesman_code: string;
    opening_due: string;
    billed_today: string;
    returned_today: string;
    cash_collected: string;
    online_collected: string;
    closing_due: string;
    first_bill_at: string | null;
    first_return_at: string | null;
    first_cash_at: string | null;
    first_online_at: string | null;
  }>(
    db,
    sql`select 
          s.id as salesman_id,
          s.name as salesman_name,
          s.code as salesman_code,
          coalesce(sum(j.debit - j.credit) filter(where d.business_date < ${date}::date), 0)::numeric(18,2)::text as opening_due,
          coalesce(sum(j.debit) filter(where d.business_date = ${date}::date and d.kind = 'bill' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)), 0)::numeric(18,2)::text as billed_today,
          coalesce(sum(j.credit) filter(where d.business_date = ${date}::date and d.kind = 'return' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)), 0)::numeric(18,2)::text as returned_today,
          coalesce(sum(j.credit) filter(where d.business_date = ${date}::date and d.kind = 'receipt' and coalesce(d.data->>'method', 'cash') = 'cash' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)), 0)::numeric(18,2)::text as cash_collected,
          coalesce(sum(j.credit) filter(where d.business_date = ${date}::date and ((d.kind = 'receipt' and coalesce(d.data->>'method', 'cash') = 'online') or d.kind = 'identify') and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)), 0)::numeric(18,2)::text as online_collected,
          coalesce(sum(j.debit - j.credit) filter(where d.business_date <= ${date}::date), 0)::numeric(18,2)::text as closing_due,
          min(d.created_at) filter(where d.business_date = ${date}::date and d.kind = 'bill' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date))::text as first_bill_at,
          min(d.created_at) filter(where d.business_date = ${date}::date and d.kind = 'return' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date))::text as first_return_at,
          min(d.created_at) filter(where d.business_date = ${date}::date and d.kind = 'receipt' and coalesce(d.data->>'method', 'cash') = 'cash' and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date))::text as first_cash_at,
          min(d.created_at) filter(where d.business_date = ${date}::date and ((d.kind = 'receipt' and coalesce(d.data->>'method', 'cash') = 'online') or d.kind = 'identify') and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date))::text as first_online_at
        from salesmen s
        left join journal j on j.org = s.org and j.account = 'trade:' || s.id::text
        left join documents d on d.id = j.document_id and d.org = s.org
        where s.org = ${a.org}
          and ${isNotDirectSalesman}
        group by s.id, s.name, s.code
        having 
          coalesce(sum(j.debit - j.credit) filter(where d.business_date <= ${date}::date), 0) != 0
          or coalesce(sum(j.debit) filter(where d.business_date = ${date}::date), 0) != 0
          or coalesce(sum(j.credit) filter(where d.business_date = ${date}::date), 0) != 0
          or exists(
            select 1 from receipt_claims rc
            where rc.org = s.org
              and rc.salesman_id = s.id
              and rc.state = 'pending'
              and rc.actual_date <= ${date}::date
          )
        order by s.code`,
  );

  // Pending online claims up to date (does not reduce dues until verified)
  const pendingClaimsRows = await rows<{
    id: string;
    salesman_id: string | null;
    foods_salesman_id: string | null;
    party: string;
    division: string;
    amount: string;
    reference: string;
    actual_date: string;
    account_name: string;
  }>(
    db,
    sql`select
          p.id,
          p.salesman_id,
          p.foods_salesman_id,
          coalesce(s.name, fs.name, 'Foods') as party,
          case when p.foods_salesman_id is not null then 'Foods' else 'Cigarettes' end as division,
          p.amount::numeric(18,2)::text as amount,
          p.reference,
          p.actual_date::text as actual_date,
          m.name as account_name
        from receipt_claims p
        left join salesmen s on s.id = p.salesman_id and s.org = p.org
        left join foods_salesmen fs on fs.id = p.foods_salesman_id and fs.org = p.org
        join money_accounts m on m.id = p.account_id and m.org = p.org
        where p.org = ${a.org}
          and p.state = 'pending'
          and p.actual_date <= ${date}::date
          and (s.id is null or ${isNotDirectSalesman})
          and coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
        order by p.actual_date desc, p.created_at desc
        limit 100`,
  );

  const pendingBySalesman = new Map<string, Decimal>();
  let totalPendingClaims = new Decimal(0);
  for (const pc of pendingClaimsRows) {
    const amt = new Decimal(pc.amount);
    totalPendingClaims = totalPendingClaims.plus(amt);
    if (pc.salesman_id) {
      pendingBySalesman.set(
        pc.salesman_id,
        (pendingBySalesman.get(pc.salesman_id) ?? new Decimal(0)).plus(amt),
      );
    }
  }

  const salesmenLedger = salesmenLedgerRaw.map((s) => {
    const opening = new Decimal(s.opening_due);
    const billed = new Decimal(s.billed_today);
    const returned = new Decimal(s.returned_today);
    const cash = new Decimal(s.cash_collected);
    const online = new Decimal(s.online_collected);
    const closing = new Decimal(s.closing_due);
    const expectedFromColumns = opening.plus(billed).minus(returned).minus(cash).minus(online);
    const otherAdjustments = closing.minus(expectedFromColumns);
    const pendingOnline = pendingBySalesman.get(s.salesman_id) ?? new Decimal(0);
    return {
      ...s,
      other_adjustments: otherAdjustments.toFixed(2),
      pending_online: pendingOnline.toFixed(2),
    };
  });

  // 6. Active physical cash accounts with individual balances as of date
  const activeCashAccounts = await rows<{
    id: string;
    name: string;
    holder: string;
  }>(
    db,
    sql`select id, name, holder from money_accounts where org = ${a.org} and type = 'cash' and active = true and coalesce(details->>'isDirectRouteAccount', '') != 'true' order by name`,
  );

  const accountsSummary = await Promise.all(
    activeCashAccounts.map(async (acc) => {
      const [balRow] = await rows<{ bal: string }>(
        db,
        sql`select coalesce(sum(j.debit - j.credit), 0)::numeric(18,2)::text as bal
            from journal j
            join documents d on d.id = j.document_id and d.org = j.org
            where j.org = ${a.org}
              and j.account = 'money:' || ${acc.id}::text
              and d.business_date <= ${date}::date`,
      );
      const closeRec = closeRecords.find((c) => c.account_id === acc.id);
      return {
        account_id: acc.id,
        account_name: acc.name,
        holder: acc.holder,
        expected: balRow?.bal ?? "0.00",
        counted: closeRec ? closeRec.counted : null,
        difference: closeRec ? closeRec.difference : null,
        reason: closeRec ? closeRec.reason : null,
      };
    }),
  );

  // 7. Double-entry integrity check for date
  const [integrityRow] = await rows<{
    doc_count: string;
    total_debits: string;
    total_credits: string;
    diff: string;
  }>(
    db,
    sql`select 
          count(distinct d.id)::text as doc_count,
          coalesce(sum(j.debit), 0)::numeric(18,2)::text as total_debits,
          coalesce(sum(j.credit), 0)::numeric(18,2)::text as total_credits,
          coalesce(sum(j.debit - j.credit), 0)::numeric(18,2)::text as diff
        from documents d
        join journal j on j.document_id = d.id and j.org = d.org
        where d.org = ${a.org} and d.business_date = ${date}::date`,
  );

  // Classify cash inflows
  let cigCashIn = new Decimal(0);
  let foodsCashIn = new Decimal(0);
  let sonyCashIn = new Decimal(0);
  let otherCashIn = new Decimal(0);

  // Classify cash outflows
  let expensesCashOut = new Decimal(0);
  let salariesCashOut = new Decimal(0);
  let depositsCashOut = new Decimal(0);
  let refundsCashOut = new Decimal(0);
  let hamaliCashOut = new Decimal(0);
  let otherCashOut = new Decimal(0);

  const bankAccounts = await rows<{ id: string; name: string }>(
    db,
    sql`select id, name from money_accounts where org = ${a.org} and type = 'bank'`,
  );
  const bankAccountIds = new Set(bankAccounts.map((b) => b.id));

  const inflowItems: Array<{
    id: string;
    no: string;
    time: string;
    created_at: string;
    division: "Cigarettes" | "Foods" | "Sony" | "Others";
    method: "cash" | "online";
    party: string;
    amount: string;
    note: string;
  }> = [];

  const outflowItems: Array<{
    id: string;
    no: string;
    time: string;
    created_at: string;
    method: "cash" | "bank";
    category: "expense" | "salary" | "deposit" | "refund" | "other";
    party: string;
    amount: string;
    note: string;
  }> = [];

  type RojmelLeftRow = {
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
  };

  type RojmelRightRow = {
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
  };

  const cashToManagerBySalesman = new Map<string, Decimal>();
  const billInfoBySalesman = new Map<string, Array<{ id: string; no: string; created_at: string }>>();
  for (const bm of billMovements) {
    if (bm.kind === "bill" && bm.salesman_id) {
      const arrBills = billInfoBySalesman.get(bm.salesman_id) ?? [];
      arrBills.push({ id: bm.id, no: bm.no, created_at: bm.created_at });
      billInfoBySalesman.set(bm.salesman_id, arrBills);
    }
  }

  const nonTradeDocMap = new Map<
    string,
    {
      id: string;
      no: string;
      time: string;
      created_at: string;
      division: "Foods" | "Sony" | "Others";
      party: string;
      label: string;
      cash: Decimal;
      online: Decimal;
      note: string;
    }
  >();
  const extraManagerCashDebits: RojmelLeftRow[] = [];
  const cashOutflowRojmelRows: RojmelRightRow[] = [];

  const formatIstTime = (ts: string | null | undefined) => {
    if (!ts) return "--:--";
    const dt = new Date(ts);
    if (Number.isNaN(dt.getTime())) return ts.slice(11, 16) || "--:--";
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(dt);
  };

  for (const m of cashMovements) {
    const debit = new Decimal(m.debit);
    const credit = new Decimal(m.credit);
    const time = formatIstTime(m.created_at);
    const note = String(m.data?.note ?? m.data?.reference ?? m.data?.category ?? m.data?.reason ?? "");

    if (debit.gt(0)) {
      let division: "Cigarettes" | "Foods" | "Sony" | "Others" = "Cigarettes";
      let party = m.salesman_name ?? "Counter cash";

      const isHandover =
        m.data?.isHandoverConfirmation === true ||
        m.data?.isHandoverConfirmation === "true" ||
        (typeof m.data?.reference === "string" && m.data.reference.includes("Cash handover confirmed")) ||
        (m.kind === "transfer" && (m.salesman_id || m.data?.salesmanId));

      if (isHandover) {
        division = "Cigarettes";
        party = m.salesman_name ?? String(m.data?.salesmanName ?? "Salesman Cash Handover");
        cigCashIn = cigCashIn.plus(debit);
        extraManagerCashDebits.push({
          id: `cash-in-${m.id}`,
          no: m.no,
          time,
          created_at: m.created_at,
          division: "Cigarettes",
          party,
          label: "Cash Handover",
          amount: debit.toFixed(2),
          note,
          docId: m.id,
        });
      } else if (m.kind === "foods_receipt" || m.data?.foodsSalesman) {
        division = "Foods";
        party = String(m.data?.foodsSalesman ?? "Foods Collection");
        foodsCashIn = foodsCashIn.plus(debit);
        const existing = nonTradeDocMap.get(m.id) ?? {
          id: m.id,
          no: m.no,
          time,
          created_at: m.created_at,
          division: "Foods" as const,
          party,
          label: "Foods",
          cash: new Decimal(0),
          online: new Decimal(0),
          note,
        };
        existing.cash = existing.cash.plus(debit);
        nonTradeDocMap.set(m.id, existing);
      } else if (m.kind === "sony_receipt" || m.data?.area) {
        division = "Sony";
        party = "Sony (" + String(m.data?.area ?? "Collection") + ")";
        sonyCashIn = sonyCashIn.plus(debit);
        const existing = nonTradeDocMap.get(m.id) ?? {
          id: m.id,
          no: m.no,
          time,
          created_at: m.created_at,
          division: "Sony" as const,
          party,
          label: "Sony",
          cash: new Decimal(0),
          online: new Decimal(0),
          note,
        };
        existing.cash = existing.cash.plus(debit);
        nonTradeDocMap.set(m.id, existing);
      } else if (m.kind === "receipt" || m.kind === "bill") {
        division = "Cigarettes";
        party = m.salesman_name ?? "Salesman cash";
        cigCashIn = cigCashIn.plus(debit);
        if (m.salesman_id) {
          cashToManagerBySalesman.set(
            m.salesman_id,
            (cashToManagerBySalesman.get(m.salesman_id) ?? new Decimal(0)).plus(debit),
          );
        } else {
          extraManagerCashDebits.push({
            id: `cash-in-${m.id}`,
            no: m.no,
            time,
            created_at: m.created_at,
            division: "Cigarettes",
            party,
            label: "Counter Cash",
            amount: debit.toFixed(2),
            note,
            docId: m.id,
          });
        }
      } else if (m.kind === "employee_receipt" || m.kind === "loan") {
        division = "Others";
        party = String(m.data?.employeeName ?? m.data?.counterparty ?? m.data?.payee ?? m.kind);
        otherCashIn = otherCashIn.plus(debit);
        const existing = nonTradeDocMap.get(m.id) ?? {
          id: m.id,
          no: m.no,
          time,
          created_at: m.created_at,
          division: "Others" as const,
          party,
          label: m.kind === "employee_receipt" ? "Staff / Route Recovery" : "Loan / Borrowing",
          cash: new Decimal(0),
          online: new Decimal(0),
          note,
        };
        existing.cash = existing.cash.plus(debit);
        nonTradeDocMap.set(m.id, existing);
      } else {
        division = "Others";
        party =
          m.kind === "owner"
            ? String(m.data?.note ?? "Owner Capital / Advance")
            : m.kind === "repay"
              ? String(m.data?.counterparty ?? "Loan / Advance Repaid")
              : m.kind === "adjustment"
                ? String(m.data?.note ?? m.data?.category ?? "Cash Adjustment")
                : String(m.data?.counterparty ?? m.data?.employeeName ?? m.kind);
        otherCashIn = otherCashIn.plus(debit);
        extraManagerCashDebits.push({
          id: `cash-in-${m.id}`,
          no: m.no,
          time,
          created_at: m.created_at,
          division: "Others",
          party,
          label:
            m.kind === "opening"
              ? "Opening Cash"
              : m.kind === "reversal"
                ? "Reversal Credit"
                : m.kind === "deposit_return"
                  ? "Deposit Returned"
                  : m.kind === "repay"
                    ? "Loan / Advance Repaid"
                    : m.kind === "owner"
                      ? "Owner Capital / Advance"
                      : m.kind === "adjustment"
                        ? "Cash Adjustment (+)"
                        : m.kind,
          amount: debit.toFixed(2),
          note,
          docId: m.id,
        });
      }

      inflowItems.push({
        id: m.id,
        no: m.no,
        time,
        created_at: m.created_at,
        division,
        method: "cash",
        party,
        amount: debit.toFixed(2),
        note,
      });
    }

    if (credit.gt(0)) {
      let category: "expense" | "salary" | "deposit" | "refund" | "other" = "other";
      let party = "General";

      const isDeposit =
        m.kind === "deposit" ||
        (m.kind === "transfer" && (
          (m.data?.destinationId && bankAccountIds.has(String(m.data.destinationId))) ||
          Boolean(m.data?.bankName) ||
          (typeof m.data?.destinationAccountName === "string" && (
            m.data.destinationAccountName.toLowerCase().includes("bank") ||
            m.data.destinationAccountName.toLowerCase().includes("sbi") ||
            m.data.destinationAccountName.toLowerCase().includes("hdfc")
          )) ||
          (typeof m.data?.reference === "string" && (
            m.data.reference.toLowerCase().includes("deposit") ||
            m.data.reference.toLowerCase().includes("bank")
          )) ||
          (typeof m.data?.managerNote === "string" && (
            m.data.managerNote.toLowerCase().includes("bank")
          ))
        ));

      const isStaffPayout =
        m.kind === "salary" ||
        (m.kind === "loan" && (
          m.data?.direction === "staff" ||
          Boolean(m.data?.employeeId) ||
          String(m.data?.target ?? "").startsWith("staff:")
        )) ||
        (m.kind === "expense" && (
          Boolean(m.data?.employeeId) ||
          (typeof m.data?.category === "string" && (
            m.data.category.toLowerCase().includes("employee") ||
            m.data.category.toLowerCase().includes("salary") ||
            m.data.category.toLowerCase().includes("wage") ||
            m.data.category.toLowerCase().includes("staff")
          ))
        ));

      if (isDeposit) {
        category = "deposit";
        const bankName = String(m.data?.destinationAccountName ?? m.data?.bankName ?? "Bank");
        party = bankName.toLowerCase().includes("deposit") ? bankName : `Deposit to ${bankName}`;
        depositsCashOut = depositsCashOut.plus(credit);
      } else if (isStaffPayout) {
        category = "salary";
        party = String(m.data?.counterparty ?? m.data?.employeeName ?? m.data?.payee ?? "Staff wage / advance");
        salariesCashOut = salariesCashOut.plus(credit);
      } else if (m.kind === "hamali_cash") {
        category = "expense";
        party = String(m.data?.party ?? "Hamali Cash");
        hamaliCashOut = hamaliCashOut.plus(credit);
      } else if (m.kind === "expense") {
        category = "expense";
        party = String(m.data?.category ?? m.data?.payee ?? "Expense");
        expensesCashOut = expensesCashOut.plus(credit);
      } else if (m.kind === "refund" || m.kind === "return") {
        category = "refund";
        party = m.salesman_name ?? "Customer refund";
        refundsCashOut = refundsCashOut.plus(credit);
      } else {
        category = "other";
        party =
          m.kind === "reversal"
            ? (m.salesman_name ? `${m.salesman_name} (Reversal)` : "Reversal")
            : m.kind === "repay"
              ? "Borrowed Loan Repayment"
              : m.kind === "owner"
                ? String(m.data?.note ?? "Owner Drawing / Repayment")
                : m.kind === "adjustment"
                  ? String(m.data?.note ?? m.data?.category ?? "Cash Adjustment (−)")
                  : String(m.data?.counterparty ?? m.kind);
        otherCashOut = otherCashOut.plus(credit);
      }

      outflowItems.push({
        id: m.id,
        no: m.no,
        time,
        created_at: m.created_at,
        method: "cash",
        category,
        party,
        amount: credit.toFixed(2),
        note,
      });

      cashOutflowRojmelRows.push({
        id: `cash-out-${m.id}`,
        no: m.no,
        time,
        created_at: m.created_at,
        division: category === "deposit" ? "Bank" : "Cash",
        category,
        party,
        label:
          category === "deposit"
            ? "Bank Deposit"
            : category === "salary"
              ? "Staff / Loan"
              : category === "refund"
                ? "Refund"
                : category === "expense"
                  ? (m.kind === "hamali_cash" ? "Hamali Cash" : "Expense")
                  : m.kind === "repay"
                    ? "Loan Repayment"
                    : m.kind === "owner"
                      ? "Owner Payout"
                      : m.kind === "adjustment"
                        ? "Cash Adjustment"
                        : "Other Cash Out",
        amount: credit.toFixed(2),
        note,
        docId: m.id,
      });
    }
  }

  // Also append online inflows
  let cigOnlineIn = new Decimal(0);
  let foodsOnlineIn = new Decimal(0);
  let sonyOnlineIn = new Decimal(0);
  let hamaliOnlineIn = new Decimal(0);
  let otherOnlineIn = new Decimal(0);

  const handoverOnlineRojmelLeft: RojmelLeftRow[] = [];
  const handoverOnlineRojmelRight: RojmelRightRow[] = [];

  for (const om of onlineMovements) {
    const amt = new Decimal(om.amount);
    const div = om.division as "Cigarettes" | "Foods" | "Sony" | "Others";
    if (div === "Cigarettes") cigOnlineIn = cigOnlineIn.plus(amt);
    else if (div === "Foods") foodsOnlineIn = foodsOnlineIn.plus(amt);
    else if (div === "Sony") sonyOnlineIn = sonyOnlineIn.plus(amt);
    else if (om.kind === "hamali_online") hamaliOnlineIn = hamaliOnlineIn.plus(amt);
    else otherOnlineIn = otherOnlineIn.plus(amt);

    inflowItems.push({
      id: om.id,
      no: om.no,
      time: formatIstTime(om.created_at),
      created_at: om.created_at,
      division: div,
      method: "online",
      party: om.party,
      amount: amt.toFixed(2),
      note: om.note,
    });

    if (om.kind === "transfer" && amt.gt(0)) {
      const timeStr = formatIstTime(om.created_at);
      handoverOnlineRojmelLeft.push({
        id: `roj-onl-ho-in-${om.id}`,
        no: om.no,
        time: timeStr,
        created_at: om.created_at,
        division: "Cigarettes",
        party: om.party,
        label: "Online Handover",
        amount: amt.toFixed(2),
        note: om.note,
        docId: om.id,
      });
      handoverOnlineRojmelRight.push({
        id: `roj-onl-ho-out-${om.id}`,
        no: om.no,
        time: timeStr,
        created_at: om.created_at,
        division: "Cigarettes",
        category: "online",
        party: `Online — ${om.party}`,
        label: "UPI (Handover)",
        amount: amt.toFixed(2),
        note: om.note,
        docId: om.id,
      });
    }

    if (om.kind === "foods_receipt" || om.kind === "sony_receipt" || om.kind === "hamali_online" || om.kind === "employee_receipt" || om.kind === "loan" || om.kind === "repay") {
      const existing = nonTradeDocMap.get(om.id) ?? {
        id: om.id,
        no: om.no,
        time: formatIstTime(om.created_at),
        created_at: om.created_at,
        division: div as "Foods" | "Sony" | "Others",
        party: om.party,
        label:
          om.kind === "foods_receipt"
            ? "Foods"
            : om.kind === "sony_receipt"
              ? "Sony"
              : om.kind === "hamali_online"
                ? "Hamali Online"
                : om.kind === "employee_receipt"
                  ? "Staff / Route Recovery"
                  : om.kind === "repay"
                    ? "Loan / Advance Repaid"
                    : "Loan / Borrowing",
        cash: new Decimal(0),
        online: new Decimal(0),
        note: om.note,
      };
      existing.online = existing.online.plus(amt);
      nonTradeDocMap.set(om.id, existing);
    }
  }

  // Also query bank outflows (expenses/salaries paid directly via bank/online)
  const bankOutflowMovements = await rows<{
    id: string;
    no: string;
    date: string;
    created_at: string;
    kind: string;
    salesman_id: string | null;
    salesman_name: string | null;
    amount: string;
    data: Row;
    credit: string;
    account_id: string;
    account_name: string;
  }>(
    db,
    sql`select 
          d.id,
          d.number as "no",
          d.business_date::text as "date",
          d.created_at::text as "created_at",
          d.kind,
          d.salesman_id,
          s.name as "salesman_name",
          d.amount::numeric(18,2)::text as "amount",
          d.data,
          j.credit::numeric(18,2)::text as "credit",
          m.id as "account_id",
          m.name as "account_name"
        from journal j
        join documents d on d.id = j.document_id and d.org = j.org
        join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        where j.org = ${a.org}
          and m.type = 'bank'
          and coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
          and j.credit > 0
          and d.kind not in ('deposit', 'transfer')
          and d.business_date = ${date}::date
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)
          and not exists(select 1 from documents orig where orig.org = d.org and orig.id = d.reverses and orig.business_date = d.business_date)
        order by d.created_at asc`,
  );

  let expensesBankOut = new Decimal(0);
  let salariesBankOut = new Decimal(0);
  let refundsBankOut = new Decimal(0);
  let otherBankOut = new Decimal(0);

  for (const bm of bankOutflowMovements) {
    const credit = new Decimal(bm.credit);
    const time = formatIstTime(bm.created_at);
    const note = String(bm.data?.note ?? bm.data?.reference ?? bm.data?.category ?? bm.data?.reason ?? "");
    let category: "expense" | "salary" | "deposit" | "refund" | "other" = "other";
    let party = bm.account_name;

    const isStaffPayout =
      bm.kind === "salary" ||
      (bm.kind === "loan" && (
        bm.data?.direction === "staff" ||
        Boolean(bm.data?.employeeId) ||
        String(bm.data?.target ?? "").startsWith("staff:")
      )) ||
      (bm.kind === "expense" && (
        Boolean(bm.data?.employeeId) ||
        (typeof bm.data?.category === "string" && (
          bm.data.category.toLowerCase().includes("employee") ||
          bm.data.category.toLowerCase().includes("salary") ||
          bm.data.category.toLowerCase().includes("wage") ||
          bm.data.category.toLowerCase().includes("staff")
        ))
      ));

    if (isStaffPayout) {
      category = "salary";
      party = String(bm.data?.counterparty ?? bm.data?.employeeName ?? bm.data?.payee ?? "Staff wage / advance");
      salariesBankOut = salariesBankOut.plus(credit);
    } else if (bm.kind === "expense") {
      category = "expense";
      party = String(bm.data?.category ?? bm.data?.payee ?? bm.account_name);
      expensesBankOut = expensesBankOut.plus(credit);
    } else if (bm.kind === "refund" || bm.kind === "return") {
      category = "refund";
      party = bm.salesman_name ?? "Salesman refund";
      refundsBankOut = refundsBankOut.plus(credit);
    } else {
      category = "other";
      party = bm.kind === "reversal"
        ? (bm.salesman_name ? `${bm.salesman_name} (Reversal)` : "Bank reversal")
        : bm.kind === "repay"
          ? "Borrowed Loan Repayment"
          : bm.kind === "owner"
            ? String(bm.data?.note ?? "Owner Drawing / Repayment")
            : bm.kind === "adjustment"
              ? String(bm.data?.note ?? bm.data?.category ?? "Bank Adjustment (−)")
              : String(bm.data?.counterparty ?? bm.data?.payee ?? bm.kind);
      otherBankOut = otherBankOut.plus(credit);
    }

    outflowItems.push({
      id: bm.id,
      no: bm.no,
      time,
      created_at: bm.created_at,
      method: "bank",
      category,
      party,
      amount: credit.toFixed(2),
      note: `${bm.account_name}${note ? ` · ${note}` : ""}`,
    });
  }

  // Sort both inflow and outflow items by timestamp/time
  inflowItems.sort((x, y) => (x.created_at > y.created_at ? 1 : x.created_at < y.created_at ? -1 : 0));
  outflowItems.sort((x, y) => (x.created_at > y.created_at ? 1 : x.created_at < y.created_at ? -1 : 0));

  const totalCashInflows = cigCashIn.plus(foodsCashIn).plus(sonyCashIn).plus(otherCashIn);
  const totalCashOutflows = expensesCashOut.plus(salariesCashOut).plus(depositsCashOut).plus(refundsCashOut).plus(hamaliCashOut).plus(otherCashOut);
  const totalOnlineInflows = cigOnlineIn.plus(foodsOnlineIn).plus(sonyOnlineIn).plus(hamaliOnlineIn).plus(otherOnlineIn);
  const totalBankOutflows = expensesBankOut.plus(salariesBankOut).plus(refundsBankOut).plus(otherBankOut);

  // Expected Closing Cash = openingCash + totalCashInflows - totalCashOutflows
  const expectedClosingCash = new Decimal(openingCash).plus(totalCashInflows).minus(totalCashOutflows).toFixed(2);

  // Build Notebook-style Rojmel (Left = Opening + Bills/OldDue/GrossCollections; Right = Online + Dues + Returns + RouteHeld + CashOutflows)
  const rojmelLeft: RojmelLeftRow[] = [
    {
      id: "opening-cash",
      no: "OPEN",
      time: "--:--",
      division: "Till",
      party: "Opening Cash (Old Balance)",
      label: "Opening Silak",
      amount: openingCash,
      note: "Carried forward from previous day",
    },
  ];
  const rojmelRight: RojmelRightRow[] = [];

  const parseTimestampMs = (ts: string | null | undefined): number => {
    if (!ts) return Number.NaN;
    const normalized = ts.trim().replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
    return Date.parse(normalized);
  };

  const compareRojmelByTimeAsc = (a: { created_at?: string; time: string }, b: { created_at?: string; time: string }) => {
    const aMs = parseTimestampMs(a.created_at);
    const bMs = parseTimestampMs(b.created_at);
    if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs - bMs;
    const aKey = a.created_at ?? "";
    const bKey = b.created_at ?? "";
    if (aKey && bKey) return aKey > bKey ? 1 : aKey < bKey ? -1 : 0;
    if (aKey) return -1;
    if (bKey) return 1;
    return a.time > b.time ? 1 : a.time < b.time ? -1 : 0;
  };

  const pickEarliestTimestamp = (...values: Array<string | null | undefined>): string | undefined => {
    const valid = values.filter((v): v is string => Boolean(v && v.trim()));
    if (valid.length === 0) return undefined;
    valid.sort((a, b) => compareRojmelByTimeAsc({ created_at: a, time: "" }, { created_at: b, time: "" }));
    return valid[0];
  };

  for (const s of salesmenLedger) {
    const billed = new Decimal(s.billed_today);
    const returned = new Decimal(s.returned_today);
    const cashAll = new Decimal(s.cash_collected);
    const cashToManager = cashToManagerBySalesman.get(s.salesman_id) ?? new Decimal(0);
    const cashToRoute = Decimal.max(0, cashAll.minus(cashToManager));
    const onlinePaid = new Decimal(s.online_collected);
    const totalSettled = cashToManager.plus(cashToRoute).plus(onlinePaid);

    const netTodayBill = Decimal.max(0, billed.minus(returned));
    const returnOffsetToday = Decimal.min(returned, billed);
    const oldDueCollected = Decimal.max(0, totalSettled.minus(netTodayBill));
    const unpaidDueToday = Decimal.max(0, netTodayBill.minus(totalSettled));
    const salesmanBills = billInfoBySalesman.get(s.salesman_id) ?? [];
    const billNos = salesmanBills.map((b) => b.no).join(", ");
    const singleBillId = salesmanBills.length === 1 ? salesmanBills[0].id : undefined;

    const billTs = s.first_bill_at ?? salesmanBills[0]?.created_at ?? undefined;
    const oldDueTs = pickEarliestTimestamp(s.first_cash_at, s.first_online_at, billTs);
    const onlineTs = s.first_online_at ?? oldDueTs;
    const dueTs = billTs ?? pickEarliestTimestamp(s.first_cash_at, s.first_online_at);
    const returnTs = s.first_return_at ?? billTs;
    const routeCashTs = s.first_cash_at ?? billTs;

    if (billed.gt(0)) {
      rojmelLeft.push({
        id: `roj-bill-${s.salesman_id}`,
        no: billNos || s.salesman_code,
        time: formatIstTime(billTs),
        ...(billTs ? { created_at: billTs } : {}),
        division: "Cigarettes",
        party: s.salesman_name,
        label: "Today Bill",
        amount: billed.toFixed(2),
        note: `Code: ${s.salesman_code}`,
        ...(singleBillId ? { docId: singleBillId } : {}),
      });
    }
    if (oldDueCollected.gt(0)) {
      rojmelLeft.push({
        id: `roj-olddue-${s.salesman_id}`,
        no: s.salesman_code,
        time: formatIstTime(oldDueTs),
        ...(oldDueTs ? { created_at: oldDueTs } : {}),
        division: "Cigarettes",
        party: s.salesman_name,
        label: billed.gt(0) ? "Old Due Collected" : "Old Due / Advance",
        amount: oldDueCollected.toFixed(2),
        note: "Prior due / advance recovered today",
      });
    }
    if (onlinePaid.gt(0)) {
      rojmelRight.push({
        id: `roj-online-${s.salesman_id}`,
        no: s.salesman_code,
        time: formatIstTime(onlineTs),
        ...(onlineTs ? { created_at: onlineTs } : {}),
        division: "Cigarettes",
        category: "online",
        party: `Online — ${s.salesman_name}`,
        label: "UPI / Online",
        amount: onlinePaid.toFixed(2),
        note: "Settled via bank/UPI",
      });
    }
    if (unpaidDueToday.gt(0)) {
      rojmelRight.push({
        id: `roj-due-${s.salesman_id}`,
        no: s.salesman_code,
        time: formatIstTime(dueTs),
        ...(dueTs ? { created_at: dueTs } : {}),
        division: "Cigarettes",
        category: "due",
        party: `Due — ${s.salesman_name}`,
        label: "Unpaid Due",
        amount: unpaidDueToday.toFixed(2),
        note: "Unpaid portion of today's bill",
      });
    }
    if (returnOffsetToday.gt(0)) {
      rojmelRight.push({
        id: `roj-ret-${s.salesman_id}`,
        no: s.salesman_code,
        time: formatIstTime(returnTs),
        ...(returnTs ? { created_at: returnTs } : {}),
        division: "Cigarettes",
        category: "return",
        party: `Return — ${s.salesman_name}`,
        label: "Sales Return",
        amount: returnOffsetToday.toFixed(2),
        note: "Returned against today's bill",
      });
    }
    if (cashToRoute.gt(0)) {
      rojmelRight.push({
        id: `roj-route-${s.salesman_id}`,
        no: s.salesman_code,
        time: formatIstTime(routeCashTs),
        ...(routeCashTs ? { created_at: routeCashTs } : {}),
        division: "Cigarettes",
        category: "route_held",
        party: `Route Cash Held — ${s.salesman_name}`,
        label: "Not Handed Over",
        amount: cashToRoute.toFixed(2),
        note: "Held in route cash drawer",
      });
    }
  }

  for (const nt of nonTradeDocMap.values()) {
    const gross = nt.cash.plus(nt.online);
    if (gross.gt(0)) {
      rojmelLeft.push({
        id: `roj-nt-in-${nt.id}`,
        no: nt.no,
        time: nt.time,
        created_at: nt.created_at,
        division: nt.division,
        party: nt.party,
        label: nt.label,
        amount: gross.toFixed(2),
        note: nt.note,
        docId: nt.id,
      });
    }
    if (nt.online.gt(0)) {
      rojmelRight.push({
        id: `roj-nt-onl-${nt.id}`,
        no: nt.no,
        time: nt.time,
        created_at: nt.created_at,
        division: nt.division,
        category: "online",
        party: `Online — ${nt.party}`,
        label: `UPI (${nt.division})`,
        amount: nt.online.toFixed(2),
        note: nt.note,
        docId: nt.id,
      });
    }
  }

  for (const ex of extraManagerCashDebits) {
    rojmelLeft.push(ex);
  }
  for (const co of cashOutflowRojmelRows) {
    rojmelRight.push(co);
  }
  for (const hoLeft of handoverOnlineRojmelLeft) {
    rojmelLeft.push(hoLeft);
  }
  for (const hoRight of handoverOnlineRojmelRight) {
    rojmelRight.push(hoRight);
  }

  // Keep Opening Cash pinned as Row #1 on Left; sort today's remaining entries AM -> PM
  const openingRow = rojmelLeft[0];
  const sortedLeftEntries = rojmelLeft.slice(1).sort(compareRojmelByTimeAsc);
  rojmelLeft.splice(0, rojmelLeft.length, openingRow, ...sortedLeftEntries);
  rojmelRight.sort(compareRojmelByTimeAsc);

  const rojmelLeftTotal = rojmelLeft
    .reduce((acc, r) => acc.plus(new Decimal(r.amount)), new Decimal(0))
    .toFixed(2);
  const rojmelRightTotal = rojmelRight
    .reduce((acc, r) => acc.plus(new Decimal(r.amount)), new Decimal(0))
    .toFixed(2);
  const rojmelExpectedCash = new Decimal(rojmelLeftTotal).minus(new Decimal(rojmelRightTotal)).toFixed(2);

  // 8. Bank accounts summary as of date + other bank credits
  const bankAccountsSummary = await rows<{
    account_id: string;
    account_name: string;
    holder: string;
    opening: string;
    inflows: string;
    outflows: string;
    closing: string;
  }>(
    db,
    sql`select
          m.id as account_id,
          m.name as account_name,
          m.holder,
          coalesce(sum(j.debit - j.credit) filter(where d.business_date < ${date}::date), 0)::numeric(18,2)::text as opening,
          coalesce(sum(j.debit) filter(where d.business_date = ${date}::date), 0)::numeric(18,2)::text as inflows,
          coalesce(sum(j.credit) filter(where d.business_date = ${date}::date), 0)::numeric(18,2)::text as outflows,
          coalesce(sum(j.debit - j.credit) filter(where d.business_date <= ${date}::date), 0)::numeric(18,2)::text as closing
        from money_accounts m
        left join journal j on j.org = m.org and j.account = 'money:' || m.id::text
        left join documents d on d.id = j.document_id and d.org = m.org
        where m.org = ${a.org}
          and m.type = 'bank'
          and m.active = true
          and coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
        group by m.id, m.name, m.holder
        order by m.name`,
  );

  const bankOpeningTotal = bankAccountsSummary
    .reduce((acc, b) => acc.plus(new Decimal(b.opening)), new Decimal(0))
    .toFixed(2);
  const bankInflowsTotal = bankAccountsSummary
    .reduce((acc, b) => acc.plus(new Decimal(b.inflows)), new Decimal(0))
    .toFixed(2);
  const bankOutflowsTotal = bankAccountsSummary
    .reduce((acc, b) => acc.plus(new Decimal(b.outflows)), new Decimal(0))
    .toFixed(2);
  const bankClosingTotal = bankAccountsSummary
    .reduce((acc, b) => acc.plus(new Decimal(b.closing)), new Decimal(0))
    .toFixed(2);

  const bankOtherInflowRows = await rows<{
    id: string;
    no: string;
    created_at: string;
    kind: string;
    account_name: string;
    amount: string;
    data: Row;
  }>(
    db,
    sql`select
          d.id,
          d.number as "no",
          d.created_at::text as "created_at",
          d.kind,
          m.name as "account_name",
          j.debit::numeric(18,2)::text as "amount",
          d.data
        from journal j
        join documents d on d.id = j.document_id and d.org = j.org
        join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
        where j.org = ${a.org}
          and m.type = 'bank'
          and m.active = true
          and coalesce(m.details->>'isDirectRouteAccount', '') != 'true'
          and j.debit > 0
          and d.business_date = ${date}::date
          and d.kind not in ('receipt', 'identify', 'foods_receipt', 'sony_receipt', 'employee_receipt', 'hamali_online', 'loan', 'repay')
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id and rev.business_date = d.business_date)
          and not exists(select 1 from documents orig where orig.org = d.org and orig.id = d.reverses and orig.business_date = d.business_date)
        order by d.created_at asc`,
  );

  const bankOtherInflows = bankOtherInflowRows.map((row) => {
    let label = "Other bank credit";
    if (row.kind === "deposit_credit" || row.kind === "resolveDeposit") label = "Cash deposit credited to bank";
    else if (row.kind === "unidentified") label = "Unidentified bank credit";
    else if (row.kind === "transfer") {
      label = row.data?.isHandoverConfirmation
        ? `Online Handover — ${String(row.data?.salesmanName ?? "Route")}`
        : String(row.data?.reference ?? row.data?.managerNote ?? "Bank transfer in");
    } else if (row.kind === "deposit") label = "Direct bank deposit";
    else if (row.kind === "opening") label = "Opening bank balance";
    else if (row.kind === "owner") label = "Owner Capital / Advance";
    else if (row.kind === "adjustment") label = "Bank Adjustment (+)";
    else if (row.kind === "reversal") label = "Bank reversal credit";
    return {
      id: row.id,
      no: row.no,
      time: formatIstTime(row.created_at),
      kind: row.kind,
      account_name: row.account_name,
      party: label,
      amount: row.amount,
      note: String(row.data?.note ?? row.data?.reference ?? row.account_name ?? ""),
    };
  });

  // 9. Unsettled balances (Deposits in transit + route balances awaiting handover)
  const [transitRow] = await rows<{ bal: string }>(
    db,
    sql`select coalesce(sum(j.debit - j.credit), 0)::numeric(18,2)::text as bal
        from journal j
        join documents d on d.id = j.document_id and d.org = j.org
        where j.org = ${a.org}
          and j.account like 'transit:%'
          and d.business_date <= ${date}::date`,
  );

  const routeBalances = await rows<{
    account_id: string;
    account_name: string;
    type: string;
    balance: string;
  }>(
    db,
    sql`select
          m.id as account_id,
          m.name as account_name,
          m.type,
          coalesce(sum(j.debit - j.credit), 0)::numeric(18,2)::text as balance
        from money_accounts m
        left join journal j on j.org = m.org and j.account = 'money:' || m.id::text
        left join documents d on d.id = j.document_id and d.org = m.org and d.business_date <= ${date}::date
        where m.org = ${a.org}
          and m.active = true
          and coalesce(m.details->>'isDirectRouteAccount', '') = 'true'
        group by m.id, m.name, m.type
        having coalesce(sum(j.debit - j.credit), 0) != 0
        order by m.type, m.name`,
  );

  // Sales totals
  let grossBilled = new Decimal(0);
  let grossReturns = new Decimal(0);
  for (const b of billMovements) {
    if (b.kind === "bill") grossBilled = grossBilled.plus(new Decimal(b.amount));
    if (b.kind === "return") grossReturns = grossReturns.plus(new Decimal(b.amount));
  }
  const netSales = grossBilled.minus(grossReturns).toFixed(2);

  const totalCountedClose = closeRecords.length
    ? closeRecords.reduce((acc, c) => acc.plus(new Decimal(c.counted)), new Decimal(0)).toFixed(2)
    : null;
  const totalDiffClose = closeRecords.length
    ? closeRecords.reduce((acc, c) => acc.plus(new Decimal(c.difference)), new Decimal(0)).toFixed(2)
    : null;

  return c.json({
    date,
    is_closed: isClosed,
    close_records: closeRecords,
    accounts_summary: accountsSummary,
    bank_accounts_summary: bankAccountsSummary,
    bank_summary: {
      opening: bankOpeningTotal,
      inflows: bankInflowsTotal,
      outflows: bankOutflowsTotal,
      closing: bankClosingTotal,
    },
    bank_other_inflows: bankOtherInflows,
    cash_summary: {
      opening: openingCash,
      inflows: totalCashInflows.toFixed(2),
      outflows: totalCashOutflows.minus(depositsCashOut).toFixed(2),
      bank_deposits: depositsCashOut.toFixed(2),
      expected: expectedClosingCash,
      counted: totalCountedClose,
      difference: totalDiffClose,
      close_reason: closeRecords.length ? closeRecords.map((c) => c.reason).filter(Boolean).join("; ") : null,
    },
    rojmel_left: rojmelLeft,
    rojmel_right: rojmelRight,
    rojmel_summary: {
      left_total: rojmelLeftTotal,
      right_total: rojmelRightTotal,
      expected_cash: rojmelExpectedCash,
      matches_cash_drawer: rojmelExpectedCash === expectedClosingCash,
    },
    collections_summary: {
      cigarettes_cash: cigCashIn.toFixed(2),
      cigarettes_online: cigOnlineIn.toFixed(2),
      foods_cash: foodsCashIn.toFixed(2),
      foods_online: foodsOnlineIn.toFixed(2),
      sony_cash: sonyCashIn.toFixed(2),
      sony_online: sonyOnlineIn.toFixed(2),
      hamali_online: hamaliOnlineIn.toFixed(2),
      others_cash: otherCashIn.toFixed(2),
      others_online: otherOnlineIn.toFixed(2),
      total_cash: totalCashInflows.toFixed(2),
      total_online: totalOnlineInflows.toFixed(2),
    },
    outflows_summary: {
      expenses_cash: expensesCashOut.toFixed(2),
      expenses_bank: expensesBankOut.toFixed(2),
      hamali_cash: hamaliCashOut.toFixed(2),
      salaries_cash: salariesCashOut.toFixed(2),
      salaries_bank: salariesBankOut.toFixed(2),
      deposits_cash: depositsCashOut.toFixed(2),
      refunds_cash: refundsCashOut.toFixed(2),
      refunds_bank: refundsBankOut.toFixed(2),
      other_cash: otherCashOut.toFixed(2),
      other_bank: otherBankOut.toFixed(2),
      total_cash_outflows: totalCashOutflows.toFixed(2),
      total_bank_outflows: totalBankOutflows.toFixed(2),
    },
    sales_summary: {
      gross_billed: grossBilled.toFixed(2),
      returns: grossReturns.toFixed(2),
      net_sales: netSales,
    },
    unsettled_summary: {
      pending_claims_count: pendingClaimsRows.length,
      pending_claims_total: totalPendingClaims.toFixed(2),
      pending_claims: pendingClaimsRows,
      deposits_in_transit: transitRow?.bal ?? "0.00",
      pending_route_balances: routeBalances,
    },
    inflow_items: inflowItems,
    outflow_items: outflowItems,
    salesmen_ledger: salesmenLedger,
    integrity: {
      doc_count: Number(integrityRow?.doc_count ?? 0),
      total_debits: integrityRow?.total_debits ?? "0.00",
      total_credits: integrityRow?.total_credits ?? "0.00",
      balanced: (integrityRow?.diff ?? "0.00") === "0.00",
    },
  });
});

app.get("/api/v1/reports/godown-stock", async (c) => {
  const a = c.get("actor");
  const dateParam = c.req.query("date");
  const targetDate = dateParam ? dateSchema.parse(dateParam) : businessDate();

  const [items, recentBatches] = await Promise.all([
    rows(
      db,
      sql`
        select
          p.id,
          p.code,
          p.name,
          p.category,
          p.active,
          p.replaces_product_id,
          rep.code replaces_code,
          rep.name replaces_name,
          p.latest_mrp::text,
          c.rate::text selling_rate,
          c.unit,
          c.conversion::text,
          coalesce(sum(sm.qty_pac) filter (where sm.business_date < ${targetDate}::date), 0)::text opening_pac,
          coalesce(sum(sm.qty_pac) filter (where sm.business_date = ${targetDate}::date and sm.movement_type in ('opening', 'morning_sync', 'purchase_inward', 'adjustment')), 0)::text inward_pac,
          coalesce(-sum(sm.qty_pac) filter (where sm.business_date = ${targetDate}::date and sm.movement_type in ('bill_dispatch', 'bill_reversal')), 0)::text billed_pac,
          coalesce(sum(sm.qty_pac) filter (where sm.business_date = ${targetDate}::date and sm.movement_type in ('return_inward', 'return_reversal')), 0)::text returned_pac,
          coalesce(sum(sm.qty_pac) filter (where sm.business_date <= ${targetDate}::date), 0)::text closing_pac,
          coalesce(sum(sm.damage_qty_pac) filter (where sm.business_date <= ${targetDate}::date), 0)::text damage_pac
        from products p
        left join products rep on rep.id = p.replaces_product_id and rep.org = p.org
        left join stock_movements sm on sm.org = p.org and sm.product_id = p.id
        left join lateral (
          select rate, unit, conversion from product_configurations x
          where x.org = p.org and x.product_id = p.id and x.effective_date <= ${targetDate}::date
          order by effective_date desc, created_at desc limit 1
        ) c on true
        where p.org = ${a.org}
          and p.code not in ('DEMO-A', 'DEMO-B', 'DEMO-C')
          and coalesce(p.category, 'CG-01 CIGARETTE') in ('CG-01 CIGARETTE', 'cigarette')
        group by p.id, rep.code, rep.name, c.rate, c.unit, c.conversion
        order by p.category, p.code
      `,
    ),
    rows(
      db,
      sql`
        select id, business_date::text, source_filename, as_on_date, warehouse, total_items, new_products_linked, new_products_created, mrp_changes_count, created_at::text
        from stock_sync_batches
        where org = ${a.org}
        order by created_at desc
        limit 10
      `,
    ),
  ]);

  return c.json({
    date: targetDate,
    items,
    recentBatches,
  });
});

app.get("/api/v1/reports/:name", async (c) => {
  const a = c.get("actor"),
    name = z
      .enum([
        "transactions",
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
        "manager_cash",
        "online_verification",
      ])
      .parse(c.req.param("name")),
    from = dateSchema.parse(
      c.req.query("from") ?? businessDate().slice(0, 7) + "-01",
    ),
    to = dateSchema.parse(c.req.query("to") ?? businessDate()),
    offset = page(c.req.query("offset")),
    limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(50000)
      .default(5000)
      .parse(c.req.query("limit") ?? "5000"),
    accountId = z.string().uuid().optional().safeParse(c.req.query("accountId")).data;
  ensure(from <= to, "From must be before to");
  let result: Record<string, unknown>[];
  let summary: Record<string, unknown> | undefined;
  switch (name) {
    case "transactions": {
      const txSearch = (c.req.query("search") ?? "").trim().slice(0, 200);
      const txNo = (c.req.query("no") ?? "").trim().slice(0, 100);
      const txDate = (c.req.query("dateSearch") ?? "").trim().slice(0, 100);
      const txType = (c.req.query("type") ?? "").trim().slice(0, 100);
      const txCategory = (c.req.query("category") ?? "").trim().slice(0, 100);
      const txAmount = (c.req.query("amount") ?? "").trim().slice(0, 100);
      const txStatus = (c.req.query("status") ?? "").trim().slice(0, 100);
      const txNote = (c.req.query("note") ?? "").trim().slice(0, 100);

      const txFilters = [sql`1 = 1`];
      if (txSearch) {
        const q = "%" + txSearch.replace(/[%_\\]/g, "\\$&") + "%";
        txFilters.push(
          sql`(coalesce(no, '') ilike ${q} or coalesce(date, '') ilike ${q} or coalesce(type, '') ilike ${q} or coalesce(category, '') ilike ${q} or coalesce(subtext, '') ilike ${q} or coalesce(amount, '') ilike ${q} or coalesce(note, '') ilike ${q})`,
        );
      }
      if (txNo) {
        const q = "%" + txNo.replace(/[%_\\]/g, "\\$&") + "%";
        txFilters.push(sql`coalesce(no, '') ilike ${q}`);
      }
      if (txDate) {
        const q = "%" + txDate.replace(/[%_\\]/g, "\\$&") + "%";
        txFilters.push(sql`(coalesce(date, '') ilike ${q} or to_char(date::date, 'DD Mon YYYY') ilike ${q})`);
      }
      if (txType) {
        const tf = txType.toLowerCase();
        if (tf === "foods_receipt") {
          txFilters.push(sql`lower(coalesce(type, '')) like 'foods_receipt%'`);
        } else {
          txFilters.push(sql`lower(coalesce(type, '')) = ${tf}`);
        }
      }
      if (txCategory) {
        const q = "%" + txCategory.replace(/[%_\\]/g, "\\$&") + "%";
        txFilters.push(sql`(coalesce(category, '') ilike ${q} or coalesce(subtext, '') ilike ${q})`);
      }
      if (txAmount) {
        const q = "%" + txAmount.replace(/[%_\\]/g, "\\$&") + "%";
        txFilters.push(sql`coalesce(amount, '') ilike ${q}`);
      }
      if (txStatus) {
        const sf = txStatus.toLowerCase();
        if (sf.includes("revers")) {
          txFilters.push(sql`(reversed = true or type = 'reversal')`);
        } else if (sf.includes("return")) {
          txFilters.push(sql`(returned = true or type = 'sales_return')`);
        } else if (sf.includes("settl")) {
          txFilters.push(sql`lower(coalesce(settlement, '')) like 'settl%'`);
        } else if (sf.includes("part")) {
          txFilters.push(sql`lower(coalesce(settlement, '')) like 'part%'`);
        } else if (sf.includes("unpaid")) {
          txFilters.push(sql`lower(coalesce(settlement, '')) = 'unpaid'`);
        } else if (sf.includes("post")) {
          txFilters.push(sql`(settlement is null and reversed = false)`);
        }
      }
      if (txNote) {
        const q = "%" + txNote.replace(/[%_\\]/g, "\\$&") + "%";
        txFilters.push(sql`coalesce(note, '') ilike ${q}`);
      }
      const txWhere = sql.join(txFilters, sql` and `);

      const txCte = sql`with tx as (select 
          d.id,
        d.number as "no",
        d.business_date:: text as "date",
          d.created_at:: text as "created_at",
            u.email as actor_email,
            upper(substring(coalesce(u.email, u.name, 'U') from 1 for 1)) as actor_initial,
          case 
            when d.kind = 'bill' then 'bill'
            when d.kind = 'receipt' and(coalesce(d.data ->> 'isHandoverConfirmation', 'false') = 'true' or(d.data ? 'reference' and d.data ->> 'reference' like 'Cash handover confirmed%')) then 'cash_handover'
            when d.kind = 'receipt' and coalesce(d.data ->> 'method', 'cash') = 'online' then 'receipt_online'
            when d.kind = 'receipt' then 'receipt_cash'
            when d.kind = 'identify' then 'receipt_online'
            when d.kind = 'foods_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or(coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'cashAmount'):: numeric, 0) = 0)) then 'foods_receipt_online'
            when d.kind = 'foods_receipt' and(coalesce(d.data ->> 'method', '') = 'cash' or(coalesce((d.data ->> 'cashAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'bankAmount'):: numeric, 0) = 0)) then 'foods_receipt_cash'
            when d.kind = 'foods_receipt' then 'foods_receipt'
            when d.kind = 'sony_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or(coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'cashAmount'):: numeric, 0) = 0)) then 'sony_receipt_online'
            when d.kind = 'sony_receipt' and(coalesce(d.data ->> 'method', '') = 'cash' or(coalesce((d.data ->> 'cashAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'bankAmount'):: numeric, 0) = 0)) then 'sony_receipt_cash'
            when d.kind = 'sony_receipt' then 'sony_receipt'
            when d.kind = 'hamali_online' then 'hamali_online'
            when d.kind = 'hamali_cash' then 'hamali_cash'
            when d.kind = 'expense' then 'expense'
            when d.kind = 'salary' then 'salary'
            when d.kind = 'employee_receipt' then 'employee_receipt'
            when d.kind = 'deposit' then 'bank_deposit'
            when d.kind = 'transfer' then 'cash_transfer'
            when d.kind = 'loan' then coalesce(d.data ->> 'direction', 'loan')
            when d.kind = 'return' then 'sales_return'
            when d.kind = 'refund' then 'salesman_refund'
            else d.kind
end as "type",
          case 
            when coalesce(c.customer_name, d.data ->> 'customerName') is not null then coalesce(c.customer_name, d.data ->> 'customerName')
            when d.kind in ('receipt', 'identify') and(coalesce(d.data ->> 'isHandoverConfirmation', 'false') = 'true' or(d.data ? 'reference' and d.data ->> 'reference' like 'Cash handover confirmed%')) then coalesce(s.name, d.data ->> 'salesmanName', 'Salesman')
            when d.kind in ('receipt', 'identify') then coalesce(s.name, '—')
            when d.kind = 'bill' then coalesce(s.name, '—')
            when d.kind = 'foods_receipt' then coalesce(d.data ->> 'foodsSalesman', 'Foods')
            when d.kind = 'sony_receipt' then coalesce('Sony (' || (d.data ->> 'area') || ')', 'Sony Collection')
            when d.kind = 'hamali_online' then coalesce(d.data ->> 'party', 'Hamali Online')
            when d.kind = 'hamali_cash' then coalesce(d.data ->> 'party', 'Hamali Cash')
            when d.kind = 'salary' then coalesce(d.data ->> 'payee', d.data ->> 'employeeName', 'Staff')
            when d.kind = 'employee_receipt' then coalesce(d.data ->> 'employeeName', d.data ->> 'payee', 'Staff')
            when d.kind = 'expense' then coalesce(d.data ->> 'category', 'Operating expense')
            when d.kind = 'deposit' then coalesce(dest_acc.name, d.data ->> 'destinationAccountName', 'Demo receiving bank')
            when d.kind = 'transfer' then coalesce(
              case
  when dest_acc.name is not null then 'To: ' || dest_acc.name
                when src_acc.name is not null then 'From: ' || src_acc.name
              end,
              case when d.data ? 'destinationAccountName' then 'To: ' || (d.data ->> 'destinationAccountName') end,
              case when d.data ? 'sourceAccountName' then 'From: ' || (d.data ->> 'sourceAccountName') end,
  'Demo receiving bank'
)
            when d.kind = 'loan' then coalesce(d.data ->> 'counterparty', '—')
            when d.kind = 'return' then coalesce(s.name, '—')
            else coalesce(s.name, d.data ->> 'category', d.data ->> 'payee', '—')
end as "category",
          case 
            when coalesce(c.customer_name, d.data ->> 'customerName') is not null then s.name
            when d.kind in ('receipt', 'identify') and(coalesce(d.data ->> 'isHandoverConfirmation', 'false') = 'true' or(d.data ? 'reference' and d.data ->> 'reference' like 'Cash handover confirmed%')) then 'Cash Handover'
            when d.kind = 'transfer' and(src_acc.name is not null or d.data ? 'sourceAccountName') then 'from ' || coalesce(src_acc.name, d.data ->> 'sourceAccountName')
            else null
end as "subtext",
  (case when d.reverses is null then d.amount else -d.amount end):: numeric(18, 2):: text as "amount",
          case 
            when d.kind <> 'bill' then null 
            when coalesce(ap.applied, 0) >= d.amount then 'Settled' 
            when coalesce(ap.applied, 0) > 0 then 'Part-paid / credited' 
            else 'Unpaid' 
          end settlement,
  exists(select 1 from documents r where r.org = d.org and r.reverses = d.id) reversed,
          case 
            when d.kind = 'bill' then exists(
    select 1 from documents ret 
              where ret.org = d.org 
                and ret.kind = 'return' 
                and(
      ret.data ->> 'billId' = d.id:: text 
                  or exists(
        select 1 from bill_lines bl 
                    where bl.org = d.org and bl.document_id = d.id and bl.id = ret.return_line_id
      )
    )
                and not exists(select 1 from documents rev where rev.org = ret.org and rev.reverses = ret.id)
  )
            else false 
          end returned,
  coalesce(
    d.data ->> 'note',
    d.data ->> 'notes',
    d.data ->> 'remarks',
    d.data ->> 'reference',
    d.data ->> 'paperReference',
    d.data ->> 'reason'
  ) as "note"
        from documents d
        left join "user" u on u.id = d.actor
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        left join itc_customers c on(c.id = d.customer_id or c.id:: text = d.data ->> 'customerId') and c.org = d.org
        left join money_accounts src_acc on src_acc.org = d.org and src_acc.id:: text = coalesce(d.data ->> 'sourceId', d.data ->> 'sourceAccountId')
        left join money_accounts dest_acc on dest_acc.org = d.org and dest_acc.id:: text = coalesce(d.data ->> 'destinationId', d.data ->> 'accountId')
        left join lateral(
    select sum(x.amount) applied 
          from allocations x 
          join allocation_heads h on h.salesman_id = x.salesman_id and h.generation = x.generation 
          where x.org = d.org and x.charge_id = d.id
  ) ap on true 
        where d.org = ${ a.org }
          and d.business_date between ${ from } and ${ to }
        )`;

      const [txSum] = await rows<{
        total_count: string;
        billed: string;
        collections: string;
        outflows: string;
        transfers: string;
      }>(
        db,
        sql`${ txCte }
select
count(*):: text as total_count,
  coalesce(sum(case when not reversed and type = 'bill' then amount:: numeric when not reversed and type = 'sales_return' then - amount:: numeric else 0 end), 0):: numeric(18, 2):: text as billed,
    coalesce(sum(case when not reversed and(type in ('receipt_cash', 'receipt_online', 'employee_receipt', 'hamali_online') or type like 'foods_receipt%' or type like 'sony_receipt%') then amount:: numeric else 0 end), 0):: numeric(18, 2):: text as collections,
      coalesce(sum(case when not reversed and type in ('expense', 'hamali_cash', 'salary', 'staff', 'given', 'salesman_refund') then amount:: numeric else 0 end), 0):: numeric(18, 2):: text as outflows,
        coalesce(sum(case when not reversed and type in ('bank_deposit', 'cash_transfer', 'cash_handover') then amount:: numeric else 0 end), 0):: numeric(18, 2):: text as transfers
        from tx
        where ${ txWhere } `,
      );
      summary = txSum ?? {
        total_count: "0",
        billed: "0.00",
        collections: "0.00",
        outflows: "0.00",
        transfers: "0.00",
      };

      result = await rows(
        db,
        sql`${ txCte }
select * from tx
        where ${ txWhere }
        order by date desc, created_at desc
        limit ${ limit } offset ${ offset } `,
      );
      break;
    }
    case "outstanding":
      result = await rows(
        db,
        sql`select s.id, s.code, s.name, coalesce(sum(j.debit - j.credit) filter(where d.business_date <= ${ to }:: date), 0):: numeric(18, 2)::text signed_balance, greatest(coalesce(sum(j.debit - j.credit) filter(where d.business_date <= ${ to }:: date), 0), 0):: numeric(18, 2)::text due, greatest(-coalesce(sum(j.debit - j.credit) filter(where d.business_date <= ${ to }:: date), 0), 0):: numeric(18, 2)::text advance from salesmen s left join journal j on j.org = s.org and j.account = 'trade:' || s.id::text left join documents d on d.id = j.document_id where s.org = ${ a.org } group by s.id order by s.code limit 100 offset ${ offset } `,
      );
      break;
    case "products":
      result = await rows(
        db,
        sql`with movements as (select d.id source_id, d.kind, d.data, d.return_line_id, 1::numeric sign from documents d where d.org = ${ a.org } and d.kind in ('bill', 'return') and d.business_date between ${ from } and ${ to } union all select o.id, o.kind, o.data, o.return_line_id, -1::numeric from documents r join lateral(select id, kind, data, return_line_id from documents x where x.id = r.reverses and x.kind in ('bill', 'return') limit 1)o on true where r.org = ${ a.org } and r.reverses is not null and r.business_date between ${ from } and ${ to }), effective as (select l.product_id, l.snapshot, l.quantity * m.sign billed, 0::numeric returned from movements m join bill_lines l on l.document_id = m.source_id and l.org = ${ a.org } where m.kind = 'bill' union all select l.product_id, l.snapshot, 0:: numeric, (m.data ->> 'quantity'):: numeric * m.sign from movements m join bill_lines l on l.id = m.return_line_id and l.org = ${ a.org } where m.kind = 'return') select product_id, snapshot ->> 'name' product, snapshot ->> 'unit' unit, snapshot ->> 'conversion' conversion, snapshot ->> 'basis' basis, snapshot ->> 'rate' rate, sum(billed)::text billed_quantity, sum(returned)::text returned_quantity from effective group by product_id, snapshot ->> 'name', snapshot ->> 'unit', snapshot ->> 'conversion', snapshot ->> 'basis', snapshot ->> 'rate' order by product limit 100 offset ${ offset } `,
      );
      break;
    case "collections":
      result = await rows(
        db,
        sql`select d.id, d.number, d.business_date::text date, d.created_at::text created_at, s.name salesman_name, coalesce(o.kind, d.kind) type, coalesce(o.data ->> 'method', d.data ->> 'method',case when coalesce(o.kind, d.kind) = 'identify' then 'identified bank credit' end) method,case when d.reverses is null then d.amount else -d.amount end:: numeric(18, 2)::text amount, d.salesman_id, coalesce(o.data ->> 'accountId', d.data ->> 'accountId') account_id from documents d left join documents o on o.id = d.reverses and o.org = d.org left join salesmen s on s.id = d.salesman_id and s.org = d.org where d.org = ${ a.org } and coalesce(o.kind, d.kind) in ('receipt', 'identify', 'refund') and coalesce(d.data ->> 'isHandoverConfirmation', o.data ->> 'isHandoverConfirmation', 'false') != 'true' and not(coalesce(d.data ->> 'reference', o.data ->> 'reference', '') like 'Cash handover confirmed%') and d.business_date between ${ from } and ${ to } order by d.business_date, d.created_at limit 100 offset ${ offset } `,
      );
      break;
    case "expenses":
      result = await rows(
        db,
        sql`select substring(j.account from 9) category, sum(j.debit - j.credit):: numeric(18, 2)::text expense from journal j join documents d on d.id = j.document_id where j.org = ${ a.org } and j.account like 'expense:%' and d.business_date between ${ from } and ${ to } group by j.account order by j.account limit 100 offset ${ offset } `,
      );
      break;
    case "loans":
      result = await rows(
        db,
        sql`select d.id, d.number, d.data ->> 'direction' direction, d.data ->> 'counterparty' counterparty, d.business_date::text date, d.created_at::text created_at, d.amount principal, coalesce(sum(j.debit - j.credit) filter(where x.business_date <= ${ to }:: date), 0):: numeric(18, 2)::text signed_outstanding from documents d left join journal j on j.org = d.org and j.account = d.data ->> 'target' left join documents x on x.id = j.document_id where d.org = ${ a.org } and d.kind = 'loan' and d.business_date <= ${ to }::date group by d.id order by d.created_at desc limit 100 offset ${ offset } `,
      );
      break;
    case "deposits":
      result = await rows(
        db,
        sql`select d.id, d.number, d.business_date::text date, d.created_at::text created_at, d.amount handed_over, coalesce(sum(j.credit - j.debit) filter(where coalesce(o.kind, x.kind) = 'deposit_credit' and x.business_date <= ${ to }:: date), 0):: numeric(18, 2)::text credited, coalesce(sum(j.credit - j.debit) filter(where coalesce(o.kind, x.kind) = 'deposit_return' and x.business_date <= ${ to }:: date), 0):: numeric(18, 2)::text returned, coalesce(sum(j.debit - j.credit) filter(where x.business_date <= ${ to }:: date), 0):: numeric(18, 2)::text in_transit from documents d left join journal j on j.org = d.org and j.account = 'transit:' || (d.data ->> 'transitId') left join documents x on x.id = j.document_id left join documents o on o.id = x.reverses where d.org = ${ a.org } and d.kind = 'deposit' and d.business_date <= ${ to }::date group by d.id order by d.created_at desc limit 100 offset ${ offset } `,
      );
      break;
    case "closes": {
      const closeSearch = (c.req.query("search") ?? "").trim().slice(0, 200);
      const closeSearchCond = closeSearch
        ? sql`and(
  m.name ilike ${ "%" + closeSearch + "%" }
            or c.date:: text ilike ${ "%" + closeSearch + "%" }
            or coalesce(c.reason, '') ilike ${ "%" + closeSearch + "%" }
            or c.state ilike ${ "%" + closeSearch + "%" }
            or c.expected:: text ilike ${ "%" + closeSearch + "%" }
            or c.counted:: text ilike ${ "%" + closeSearch + "%" }
            or c.difference:: text ilike ${ "%" + closeSearch + "%" }
)`
        : sql``;
      result = await rows(
        db,
        sql`select c.id, c.date:: text, c.created_at::text created_at, m.name account, c.expected, c.counted, c.difference, c.reason, c.state from closes c join money_accounts m on m.id = c.account_id and m.org = c.org where c.org = ${ a.org } and c.date between ${ from } and ${ to } ${ closeSearchCond } order by c.date desc, c.created_at desc limit ${ limit } offset ${ offset } `,
      );
      break;
    }
    case "reconciliation":
      result = await rows(
        db,
        sql`select r.id, r.date:: text, r.created_at::text created_at, m.name account, r.statement, r.book, r.state, (r.statement - r.book):: numeric(18, 2)::text difference, r.matches from reconciliations r join money_accounts m on m.id = r.account_id and m.org = r.org where r.org = ${ a.org } and r.date between ${ from } and ${ to } order by r.date desc, r.created_at desc limit 100 offset ${ offset } `,
      );
      break;
    case "claims":
      result = await rows(
        db,
        sql`select p.id, case when p.reference like 'HAMALI:%' then 'Hamali' else coalesce(s.name, fs.name, 'Foods') end salesman, p.actual_date::text reported_date, p.created_at::text created_at, p.amount, p.reference, p.state, p.reason from receipt_claims p left join salesmen s on s.id = p.salesman_id and s.org = p.org left join foods_salesmen fs on fs.id = p.foods_salesman_id and fs.org = p.org where p.org = ${ a.org } and p.actual_date between ${ from } and ${ to } order by p.created_at desc limit 100 offset ${ offset } `,
      );
      break;
    case "ageing":
      ensure(
        to === businessDate(),
        "Ageing allocation view currently supports today only; historic statement balances remain available",
      );
      result = await rows(
        db,
        sql`with applied as (select x.charge_id, sum(x.amount) amount from allocations x join allocation_heads h on h.salesman_id = x.salesman_id and h.generation = x.generation where x.org = ${ a.org } group by x.charge_id) select d.id, d.number,case when d.data ->> 'customerName' is not null and trim(d.data ->> 'customerName') != '' then s.name || ' / ' || (d.data ->> 'customerName') else s.name end salesman, d.business_date::text date, d.created_at::text created_at,case when d.kind = 'opening' then 'Unknown before cutover' else (${ to }:: date - d.business_date):: text || ' days' end age, (d.amount - coalesce(applied.amount, 0)):: numeric(18, 2)::text remaining from documents d join salesmen s on s.id = d.salesman_id and s.org = d.org left join applied on applied.charge_id = d.id where d.org = ${ a.org } and d.kind in ('bill', 'opening') and d.business_date <= ${ to }::date and exists(select 1 from journal j where j.document_id = d.id and j.account = 'trade:' || s.id:: text and j.debit > 0) and d.amount > coalesce(applied.amount, 0) and not exists(select 1 from documents r where r.reverses = d.id) order by d.business_date, d.created_at limit 100 offset ${ offset } `,
      );
      break;
    case "manager_cash":
      result = await rows(
        db,
        sql`select
d.id,
  d.number as "no",
  d.business_date:: text as "date",
    d.created_at:: text as "created_at",
      m.name as "account",
          case 
            when j.debit > 0 then 'IN'
            else 'OUT'
end as "direction",
          case 
            when d.kind = 'receipt' and(coalesce(d.data ->> 'isHandoverConfirmation', 'false') = 'true' or(d.data ? 'reference' and d.data ->> 'reference' like 'Cash handover confirmed%')) then 'cash_handover'
            when d.kind = 'receipt' and coalesce(d.data ->> 'method', 'cash') = 'online' then 'receipt_online'
            when d.kind = 'receipt' then 'receipt_cash'
            when d.kind = 'identify' then 'receipt_online'
            when d.kind = 'foods_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or(coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'cashAmount'):: numeric, 0) = 0)) then 'foods_receipt_online'
            when d.kind = 'foods_receipt' and(coalesce(d.data ->> 'method', '') = 'cash' or(coalesce((d.data ->> 'cashAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'bankAmount'):: numeric, 0) = 0)) then 'foods_receipt_cash'
            when d.kind = 'foods_receipt' then 'foods_receipt'
            when d.kind = 'sony_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or(coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'cashAmount'):: numeric, 0) = 0)) then 'sony_receipt_online'
            when d.kind = 'sony_receipt' and(coalesce(d.data ->> 'method', '') = 'cash' or(coalesce((d.data ->> 'cashAmount'):: numeric, 0) > 0 and coalesce((d.data ->> 'bankAmount'):: numeric, 0) = 0)) then 'sony_receipt_cash'
            when d.kind = 'sony_receipt' then 'sony_receipt'
            when d.kind = 'hamali_online' then 'hamali_online'
            when d.kind = 'hamali_cash' then 'hamali_cash'
            when d.kind = 'employee_receipt' then 'employee_receipt'
            when d.kind = 'deposit' then 'bank_deposit'
            when d.kind = 'transfer' then 'cash_transfer'
            when d.kind = 'expense' then 'expense'
            when d.kind = 'salary' then 'salary'
            when d.kind = 'loan' then coalesce(d.data ->> 'direction', 'loan')
            when d.kind = 'return' then 'sales_return'
            when d.kind = 'refund' then 'salesman_refund'
            when d.kind = 'owner' then coalesce(d.data ->> 'classification', 'owner')
            when d.kind = 'reversal' then 'reversal'
            else d.kind
end as "type",
          case 
            when d.kind in ('receipt', 'identify') and(coalesce(d.data ->> 'isHandoverConfirmation', 'false') = 'true' or(d.data ? 'reference' and d.data ->> 'reference' like 'Cash handover confirmed%')) then coalesce(s.name, d.data ->> 'salesmanName', 'Salesman') || ' (Cash Handover)'
            when d.kind in ('receipt', 'identify') then coalesce(s.name, d.data ->> 'salesmanName', '—')
            when d.kind = 'foods_receipt' then coalesce(d.data ->> 'foodsSalesman', 'Foods')
            when d.kind = 'sony_receipt' then coalesce('Sony (' || (d.data ->> 'area') || ')', 'Sony Collection')
            when d.kind = 'hamali_online' then coalesce(d.data ->> 'party', 'Hamali Online')
            when d.kind = 'hamali_cash' then coalesce(d.data ->> 'party', 'Hamali Cash')
            when d.kind = 'employee_receipt' then coalesce(d.data ->> 'employeeName', d.data ->> 'payee', 'Staff')
            when d.kind = 'expense' then coalesce(d.data ->> 'category', d.data ->> 'payee', 'Operating expense')
            when d.kind = 'salary' then coalesce(d.data ->> 'payee', d.data ->> 'employeeName', 'Staff')
            when d.kind = 'deposit' then coalesce(dest_m.name, 'Bank deposit')
            when d.kind = 'transfer' and j.debit > 0 then coalesce(src_m.name, 'Other cash/bank')
            when d.kind = 'transfer' and j.credit > 0 then coalesce(dest_m.name, 'Other cash/bank')
            when d.kind = 'loan' then coalesce(d.data ->> 'counterparty', '—')
            when d.kind = 'refund' then coalesce(s.name, 'Salesman')
            when d.kind = 'owner' then 'Owner'
            when d.kind = 'reversal' then coalesce(s.name, 'Reversal')
            else coalesce(s.name, d.data ->> 'category', d.data ->> 'payee', '—')
end as "party_or_category",
  j.debit:: numeric(18, 2):: text as "inflow",
    j.credit:: numeric(18, 2):: text as "outflow",
      coalesce(d.data ->> 'reference', d.data ->> 'note', d.data ->> 'managerNote', '—') as "note"
        from journal j
        join documents d on d.id = j.document_id
        join money_accounts m on j.account = 'money:' || m.id::text and m.org = j.org
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        left join money_accounts src_m on src_m.id:: text = (d.data ->> 'sourceId') and src_m.org = d.org
        left join money_accounts dest_m on dest_m.id:: text = (d.data ->> 'destinationId') and dest_m.org = d.org
        where j.org = ${ a.org }
and(${ accountId? sql`m.id = ${accountId}` : sql`(m.name = 'Demo manager cash' or m.type = 'cash')`})
and(j.debit > 0 or j.credit > 0)
          and d.business_date between ${ from } and ${ to }
        order by d.business_date desc, d.created_at desc
        limit 100 offset ${ offset } `,
      );
      break;
    case "online_verification": {
      const statusFilter = c.req.query("status") ?? "pending";
      const searchQ = (c.req.query("search") ?? "").trim().slice(0, 200);
      const statusCond =
        statusFilter === "pending"
          ? sql`and coalesce(o_rec.rechecked, false) != true`
          : statusFilter === "rechecked"
            ? sql`and o_rec.rechecked = true`
            : sql``;
      const accountCond = accountId
        ? sql`and(coalesce(d.data ->> 'accountId', d.data ->> 'bankAccountId') = ${ accountId } or m.id = ${ accountId }:: uuid or m2.id = ${ accountId }:: uuid)`
        : sql``;
      const searchCond = searchQ
        ? sql`and(
  d.number ilike ${ "%" + searchQ + "%" }
            or coalesce(s.name, '') ilike ${ "%" + searchQ + "%" }
            or coalesce(m.name, m2.name, d.data ->> 'accountName', d.data ->> 'bankAccountName', '') ilike ${ "%" + searchQ + "%" }
            or coalesce(d.data ->> 'customerName', '') ilike ${ "%" + searchQ + "%" }
            or coalesce(d.data ->> 'foodsSalesman', '') ilike ${ "%" + searchQ + "%" }
            or coalesce(d.data ->> 'area', '') ilike ${ "%" + searchQ + "%" }
            or coalesce(d.data ->> 'billNo', '') ilike ${ "%" + searchQ + "%" }
            or coalesce(d.data ->> 'note', d.data ->> 'notes', d.data ->> 'reference', d.data ->> 'remarks', '') ilike ${ "%" + searchQ + "%" }
            or(
              case
    when d.kind in ('foods_receipt', 'sony_receipt') and coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0
                  then(d.data ->> 'bankAmount'):: numeric(18, 2):: text
                else d.amount:: numeric(18, 2):: text
              end
  ) ilike ${ "%" + searchQ + "%" }
)`
        : sql``;

      const [sumRow] = await rows<{
        pending_count: string;
        pending_total: string;
        rechecked_count: string;
        rechecked_total: string;
        all_count: string;
      }>(
        db,
        sql`select
count(*) filter(where coalesce(o_rec.rechecked, false) != true):: text as "pending_count",
  coalesce(sum(
            case
    when d.kind in ('foods_receipt', 'sony_receipt') and coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0
                then(d.data ->> 'bankAmount'):: numeric
              else d.amount
            end
  ) filter(where coalesce(o_rec.rechecked, false) != true), 0):: numeric(18, 2):: text as "pending_total",
    count(*) filter(where o_rec.rechecked = true):: text as "rechecked_count",
      coalesce(sum(
            case
        when d.kind in ('foods_receipt', 'sony_receipt') and coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0
                then(d.data ->> 'bankAmount'):: numeric
              else d.amount
            end
      ) filter(where o_rec.rechecked = true), 0):: numeric(18, 2):: text as "rechecked_total",
        count(*):: text as "all_count"
        from documents d
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        left join money_accounts m on m.id = nullif(d.data ->> 'accountId', '')::uuid and m.org = d.org
        left join money_accounts m2 on m2.id = nullif(d.data ->> 'bankAccountId', '')::uuid and m2.org = d.org
        left join online_rechecks o_rec on o_rec.document_id = d.id and o_rec.org = d.org
        where d.org = ${ a.org }
and(
  (d.kind = 'receipt' and coalesce(d.data ->> 'method', 'cash') = 'online' and coalesce(d.data ->> 'isHandoverConfirmation', 'false') != 'true' and not(coalesce(d.data ->> 'reference', '') like 'Cash handover confirmed%'))
            or d.kind = 'identify'
or(d.kind = 'foods_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0))
or(d.kind = 'sony_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0))
or d.kind = 'hamali_online'
          )
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
          and d.business_date between ${ from } and ${ to }
          ${ accountCond } `,
      );
      summary = sumRow ?? {
        pending_count: "0",
        pending_total: "0.00",
        rechecked_count: "0",
        rechecked_total: "0.00",
        all_count: "0",
      };

      result = await rows(
        db,
        sql`select
d.id,
  d.number as "receipt_id",
  d.business_date:: text as "date",
    d.created_at:: text as "created_at",
          case 
            when d.kind in ('foods_receipt', 'sony_receipt') and coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0
then(d.data ->> 'bankAmount'):: numeric(18, 2):: text 
            else d.amount:: numeric(18, 2):: text
end as "amount",
          case 
            when d.kind = 'receipt' and s.route = 'Direct to Customers' then 'Direct Cigarette'
            when d.kind = 'receipt' then 'Salesman Route'
            when d.kind = 'identify' then 'Direct Bank Credit'
            when d.kind = 'foods_receipt' then 'Foods Collection'
            when d.kind = 'sony_receipt' then 'Sony Collection'
            when d.kind = 'hamali_online' then 'Hamali Online'
            else 'Online Receipt'
end as "stream",
          case 
            when d.kind = 'receipt' and coalesce(d.data ->> 'customerName', '') != '' then coalesce(s.name, 'Direct') || ' • ' || (d.data ->> 'customerName')
            when d.kind = 'receipt' then coalesce(s.name, d.data ->> 'salesmanName', 'Salesman Receipt')
            when d.kind = 'identify' then coalesce(s.name, 'Direct Bank Credit')
            when d.kind = 'foods_receipt' then coalesce(d.data ->> 'foodsSalesman', 'Foods') || case when d.data ->> 'billNo' is not null and d.data ->> 'billNo' != '' then ' • Bill #' || (d.data ->> 'billNo') else '' end
            when d.kind = 'sony_receipt' then coalesce('Sony (' || (d.data ->> 'area') || ')', 'Sony Collection')
            when d.kind = 'hamali_online' then coalesce(d.data ->> 'party', 'Hamali Online')
            else coalesce(s.name, d.kind)
end as "from_detail",
  coalesce(m.name, m2.name, d.data ->> 'accountName', d.data ->> 'bankAccountName', 'Receiving bank') as "account_name",
  coalesce(
    d.data ->> 'note',
    d.data ->> 'notes',
    d.data ->> 'reference',
    d.data ->> 'remarks',
    ''
  ) as "note",
  coalesce(o_rec.rechecked, false) as "rechecked",
  o_rec.rechecked_at:: text as "rechecked_at",
    o_rec.rechecked_by as "rechecked_by"
        from documents d
        left join "user" u on u.id = d.actor
        left join salesmen s on s.id = d.salesman_id and s.org = d.org
        left join money_accounts m on m.id = nullif(d.data ->> 'accountId', '')::uuid and m.org = d.org
        left join money_accounts m2 on m2.id = nullif(d.data ->> 'bankAccountId', '')::uuid and m2.org = d.org
        left join online_rechecks o_rec on o_rec.document_id = d.id and o_rec.org = d.org
        where d.org = ${ a.org }
and(
  (d.kind = 'receipt' and coalesce(d.data ->> 'method', 'cash') = 'online' and coalesce(d.data ->> 'isHandoverConfirmation', 'false') != 'true' and not(coalesce(d.data ->> 'reference', '') like 'Cash handover confirmed%'))
            or d.kind = 'identify'
or(d.kind = 'foods_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0))
or(d.kind = 'sony_receipt' and(coalesce(d.data ->> 'method', '') = 'online' or coalesce((d.data ->> 'bankAmount'):: numeric, 0) > 0))
or d.kind = 'hamali_online'
          )
          and not exists(select 1 from documents rev where rev.org = d.org and rev.reverses = d.id)
          and d.business_date between ${ from } and ${ to }
          ${ statusCond }
          ${ accountCond }
          ${ searchCond }
        order by d.business_date desc, d.created_at desc
        limit ${ limit } offset ${ offset } `,
      );
      break;
    }
  }
  if (c.req.query("format") === "csv") {
    await db.transaction((t) =>
      auditEvent(t, a, "export", name, {
        from,
        to,
        offset,
        count: result.length,
      }),
    );
    const fields = result.length ? Object.keys(result[0]) : ["No records"];
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header(
      "Content-Disposition",
      `attachment; filename = "${name}-${from}-${to}.csv"`,
    );
    return c.body(
      "\uFEFF" +
      [
        fields,
        ...result.map((r) =>
          fields.map((f) =>
            typeof r[f] === "object" ? JSON.stringify(r[f]) : r[f],
          ),
        ),
      ]
        .map((r) => r.map(csvCell).join(","))
        .join("\r\n"),
    );
  }
  return c.json({ name, from, to, offset, rows: result, limit: 100, ...(summary ? { summary } : {}) });
});
app.get("/api/v1/books/:id", async (c) =>
  db.transaction(async (t) => {
    await t.execute(
      sql`set transaction isolation level repeatable read read only`,
    );
    const a = c.get("actor"),
      accountId = id.parse(c.req.param("id")),
      from = dateSchema.parse(c.req.query("from") ?? businessDate()),
      to = dateSchema.parse(c.req.query("to") ?? businessDate()),
      offset = page(c.req.query("offset"));
    const [m] = await rows(
      t,
      sql`select * from money_accounts where org = ${ a.org } and id = ${ accountId } `,
    );
    ensure(m, "Account not found", "NOT_FOUND", 404);
    ensure(from <= to, "Invalid date range");
    const [opening] = await rows<{ amount: string }>(
      t,
      sql`select coalesce(sum(j.debit - j.credit), 0):: numeric(18, 2)::text amount from journal j join documents d on d.id = j.document_id where j.org = ${ a.org } and j.account = ${ "money:" + accountId } and d.business_date < ${ from } `,
    );
    const entries = await rows(
      t,
      sql`with grouped as (select d.id, d.number, d.kind, d.business_date::text date, d.created_at, sum(j.debit) inflow, sum(j.credit) outflow from documents d join journal j on j.document_id = d.id where j.org = ${ a.org } and j.account = ${ "money:" + accountId } and d.business_date between ${ from } and ${ to } group by d.id) select id, number, kind, date, created_at::text created_at, inflow:: numeric(18, 2):: text, outflow:: numeric(18, 2):: text, (${ opening.amount }:: numeric + sum(inflow - outflow) over(order by date, created_at, id)):: numeric(18, 2)::text balance from grouped order by date, created_at, id limit 100 offset ${ offset } `,
    );
    return c.json({
      account: m,
      from,
      to,
      opening: opening.amount,
      ending: await balance(t, a.org, "money:" + accountId, to),
      entries,
    });
  }),
);
const liveChecks = z
  .object({
    identities: z.boolean(),
    unitsAndPrices: z.boolean(),
    openingBalances: z.boolean(),
    cashAndBankAccounts: z.boolean(),
    permissions: z.boolean(),
    printTrial: z.boolean(),
    accountantReview: z.boolean(),
    parallelTrial: z.boolean(),
    restoreDrill: z.boolean(),
    independentDeveloperReview: z.boolean(),
    hostingAndOffServerBackups: z.boolean(),
  })
  .strict();
app.patch("/api/v1/business", async (c) => {
  const a = c.get("actor");
  owner(a);
  const p = z
    .object({
      name: z.string().min(1).max(200),
      legalName: z.string().max(200).default(""),
      address: z.string().max(1000).default(""),
      contact: z.string().max(200).default(""),
      footer: z.string().max(1000).default(""),
      currency: z.literal("INR"),
      timezone: z.literal("Asia/Kolkata"),
      documentPrefix: z
        .string()
        .max(20)
        .regex(/^[A-Z0-9-]*$/)
        .default(""),
      documentStart: z
        .string()
        .regex(/^[1-9]\d{0,11}$/)
        .default("1"),
      readiness: liveChecks,
    })
    .strict()
    .parse(await c.req.json());
  await db.transaction(async (t) => {
    await lock(t, a.org);
    const [existing] = await rows<{
      setup: {
        documentBase?: string;
        documentPrefix?: string;
        documentStart?: string;
      };
    }>(t, sql`select setup from organizations where id = ${ a.org } `);
    if (existing.setup.documentBase) {
      ensure(
        p.documentPrefix === (existing.setup.documentPrefix ?? "") &&
        p.documentStart === (existing.setup.documentStart ?? "1"),
        "Document series is locked after first posting. Preserve issued numbers.",
      );
    }
    await t.execute(
      sql`update organizations set name = ${ p.name }, setup = setup || ${ JSON.stringify({ ...p, liveApproved: false }) }::jsonb where id = ${ a.org } `,
    );
    await auditEvent(t, a, "business_setup", a.org, p);
  });
  return c.json({ id: a.org });
});
app.post("/api/v1/business/approve-live", async (c) => {
  const a = c.get("actor");
  owner(a);
  await db.transaction(async (t) => {
    await lock(t, a.org);
    const [o] = await rows<{ mode: string; setup: { readiness: unknown } }>(
      t,
      sql`select mode, setup from organizations where id = ${ a.org } `,
    );
    ensure(
      o.mode === "live",
      "Demo and test organizations cannot be converted into live organizations",
    );
    const checks = liveChecks.parse(o.setup.readiness);
    ensure(
      Object.values(checks).every(Boolean),
      "Complete and independently review all live prerequisites",
    );
    const [count] = await rows<{ n: string }>(
      t,
      sql`select count(*)::text n from money_accounts where org = ${ a.org } and active and type = 'cash'`,
    );
    ensure(count.n !== "0", "Configure physical cash custody");
    const invalid = await rows(
      t,
      sql`select p.id from products p left join lateral(select confirmed from product_configurations x where x.org = p.org and x.product_id = p.id and x.effective_date <= ${ businessDate() } order by x.effective_date desc, x.created_at desc limit 1)c on true where p.org = ${ a.org } and p.active and c.confirmed is distinct from true`,
    );
    ensure(
      !invalid.length,
      "Confirm each active product unit, conversion and rate",
    );
    await t.execute(
      sql`update organizations set setup = jsonb_set(setup, '{liveApproved}', 'true') where id = ${ a.org } `,
    );
    await auditEvent(t, a, "live_setup_approval", a.org, { checks });
  });
  return c.json({ id: a.org, state: "approved" });
});
app.get("/api/v1/members", async (c) => {
  const a = c.get("actor");
  owner(a);
  return c.json(
    await rows(
      db,
      sql`select m.id, m.user_id, m.role, m.active, m.capabilities, u.name, u.email from members m join "user" u on u.id = m.user_id where m.org = ${ a.org } order by m.role, u.name`,
    ),
  );
});
app.post("/api/v1/members", async (c) => {
  const a = c.get("actor");
  owner(a);
  const p = z
    .object({
      name: z.string().min(1).max(200),
      email: z.email(),
      password: z.string().min(12).max(128),
      role: z.enum(["owner", "manager"]),
    })
    .strict()
    .parse(await c.req.json());
  const created = await auth.api.signUpEmail({
    body: { email: p.email, password: p.password, name: p.name },
  });
  await db.transaction(async (t) => {
    await lock(t, a.org);
    await t.execute(
      sql`insert into members(org, user_id, role) values(${ a.org }, ${ created.user.id }, ${ p.role })`,
    );
    await auditEvent(t, a, "member_created", created.user.id, {
      email: p.email,
      role: p.role,
    });
  });
  return c.json({ id: created.user.id }, 201);
});
app.post("/api/v1/members/:id/reset-password", async (c) => {
  const a = c.get("actor");
  owner(a);
  const userId = c.req.param("id"),
    p = z
      .object({
        password: z.string().min(12).max(128),
        reason: z.string().min(3).max(1000),
      })
      .strict()
      .parse(await c.req.json());
  const { hashPassword } = await import("better-auth/crypto");
  const hash = await hashPassword(p.password);
  await db.transaction(async (t) => {
    await lock(t, a.org);
    const [member] = await rows(
      t,
      sql`select id from members where org = ${ a.org } and user_id = ${ userId } `,
    );
    ensure(member, "Member not found", "NOT_FOUND", 404);
    await t.execute(
      sql`update account set password = ${ hash } where "userId" = ${ userId } and "providerId" = 'credential'`,
    );
    await t.execute(sql`delete from session where "userId" = ${ userId } `);
    await auditEvent(t, a, "password_reset", userId, { reason: p.reason });
  });
  return c.json({ id: userId, sessionsRevoked: true });
});
app.get("/api/v1/portability-export", async (c) => {
  const a = c.get("actor");
  owner(a);
  const data: Record<string, unknown> = {
    currency: "INR",
    timezone: "Asia/Kolkata",
    exportedAt: new Date().toISOString(),
  };
  for (const table of [
    "organizations",
    "salesmen",
    "products",
    "product_configurations",
    "money_accounts",
    "documents",
    "bill_lines",
    "journal",
    "receipt_claims",
    "bank_identities",
    "allocations",
    "allocation_heads",
    "audit",
    "closes",
    "periods",
    "reconciliations",
    "requests",
  ]) {
    data[table] = await rows(
      db,
      table === "organizations"
        ? sql`select * from organizations where id = ${ a.org } `
        : sql`select * from ${ sql.identifier(table) } where org = ${ a.org } `,
    );
  }
  data.members = await rows(
    db,
    sql`select m.user_id, m.role, m.active, m.capabilities, u.name, u.email from members m join "user" u on u.id = m.user_id where m.org = ${ a.org } `,
  );
  data.attachments = await rows(
    db,
    sql`select id, document_id, mime, size, hash, created_at from attachments where org = ${ a.org } `,
  );
  await db.transaction((t) =>
    auditEvent(t, a, "portability_export", a.org, {}),
  );
  c.header("Cache-Control", "no-store");
  c.header(
    "Content-Disposition",
    'attachment; filename="business-records.json"',
  );
  return c.json(data);
});
app.post("/api/v1/opening-import/preview", async (c) => {
  const a = c.get("actor");
  owner(a);
  const p = commands.openingBatch.parse(await c.req.json());
  const errors: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const r of p.rows) {
    if (seen.has(r.rowId))
      errors.push({ rowId: r.rowId, message: "Duplicate batch row ID" });
    seen.add(r.rowId);
    if (D(r.amount).isZero())
      errors.push({
        rowId: r.rowId,
        message:
          "Zero opening needs no financial posting; record its approval in setup notes",
      });
    if (r.legacyMode === "items")
      errors.push({
        rowId: r.rowId,
        message:
          "Legacy invoice detail import is not enabled; use approved total mode with unknown legacy age",
      });
    if (r.target === "trade" || r.target === "money" || r.target === "customer") {
      const table =
        r.target === "trade"
          ? "salesmen"
          : r.target === "customer"
            ? "itc_customers"
            : "money_accounts";
      const [target] = await rows(
        db,
        sql`select id from ${ sql.identifier(table) } where org = ${ a.org } and id = ${ r.targetId } `,
      );
      if (!target)
        errors.push({
          rowId: r.rowId,
          message: "Target is not in this business",
        });
    }
    const [existing] = await rows(
      db,
      sql`select id from documents where org = ${ a.org } and(data ->> 'targetId'=${ r.targetId } or(data ->> 'batchId'=${ p.batchId } and data ->> 'rowId'=${ r.rowId })) and kind in ('opening', 'loan') and not exists(select 1 from documents rev where rev.org = ${ a.org } and rev.reverses = documents.id)`,
    );
    if (existing)
      errors.push({
        rowId: r.rowId,
        message:
          "Existing opening detected. Exact same batch/row retry is safe; changed rows require correction.",
      });
  }
  return c.json({
    id: p.batchId,
    rows: p.rows,
    errors,
    dryRun: true,
    canFinalize: errors.length === 0,
  });
});
app.patch("/api/v1/salesmen/:id", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const salesmanId = id.parse(c.req.param("id"));
  const rawBody = await c.req.json();
  const p = salesmanSchema
    .pick({ name: true, creditLimit: true, details: true, active: true })
    .extend({ phone: z.string().nullable().optional() })
    .parse(rawBody);
  let normalizedPhone: string | null | undefined = undefined;
  if (p.phone !== undefined) {
    if (p.phone === null || p.phone.trim() === "") {
      normalizedPhone = null;
    } else {
      normalizedPhone = cleanIndianPhone(p.phone);
      ensure(normalizedPhone, "Invalid Indian mobile number. Please enter a 10-digit mobile number.", "VALIDATION");
    }
  }
  await db.transaction(async (t) => {
    await lock(t, a.org);
    const [before] = await rows(
      t,
      sql`select * from salesmen where org = ${ a.org } and id = ${ salesmanId } `,
    );
    ensure(before, "Salesman not found", "NOT_FOUND", 404);
    if (a.role !== "owner") {
      const prevLimit = before.credit_limit !== null && before.credit_limit !== undefined ? D(String(before.credit_limit)).toFixed(2) : null;
      const nextLimit = p.creditLimit !== null && p.creditLimit !== undefined ? D(String(p.creditLimit)).toFixed(2) : null;
      ensure(prevLimit === nextLimit, "Only owner sets credit limits", "FORBIDDEN", 403);
    }
    await t.execute(
      sql`update salesmen set name = ${ p.name }, active = ${ p.active }, credit_limit = ${ p.creditLimit }, details = ${ JSON.stringify(p.details) }::jsonb where org = ${ a.org } and id = ${ salesmanId } `,
    );
    // Cascade to typed columns on salesmen
    await t.execute(
      sql`update salesmen set
itc_id = ${ (p.details as Record<string, string>)?.itc_id ?? null },
beat_code = ${ (p.details as Record<string, string>)?.beat_code ?? null },
beat_name = ${ (p.details as Record<string, string>)?.beat_name ?? null },
route = ${ (p.details as Record<string, string>)?.route ?? null }
        ${ normalizedPhone !== undefined ? sql`, phone = ${normalizedPhone}` : sql`` }
        where org = ${ a.org } and id = ${ salesmanId } `,
    );
    // Cascade salesman name/itc changes to itc_customers (only cascade beat if non-empty and not Direct to Customers)
    const newBeatCode = ((p.details as Record<string, string>)?.beat_code ?? "").trim();
    const newBeatName = ((p.details as Record<string, string>)?.beat_name ?? "").trim();
    const route = ((p.details as Record<string, string>)?.route ?? "").trim();
    const itcId = ((p.details as Record<string, string>)?.itc_id ?? "").trim();
    if (route === "Direct to Customers") {
      await ensureDirectRouteAccounts(t, a.org, salesmanId, p.name);
    }
    if (newBeatCode && route !== "Direct to Customers") {
      await t.execute(
        sql`update itc_customers set
salesman_name = ${ p.name },
salesman_itc_id = coalesce(nullif(${ itcId }, ''), salesman_itc_id),
  beat_code = ${ newBeatCode },
beat_name = ${ newBeatName }
          where salesman_id = ${ salesmanId } and org = ${ a.org } `,
      );
    } else {
      await t.execute(
        sql`update itc_customers set
salesman_name = ${ p.name },
salesman_itc_id = coalesce(nullif(${ itcId }, ''), salesman_itc_id)
          where salesman_id = ${ salesmanId } and org = ${ a.org } `,
      );
    }
    await auditEvent(t, a, "salesman_policy", salesmanId, {
      before: {
        name: before.name,
        creditLimit: before.credit_limit,
        details: before.details,
      },
      after: p,
    });
  });
  return c.json({ id: salesmanId });
});

// Quick phone-only update for salesman (used by WhatsApp Share modal)
app.patch("/api/v1/salesmen/:id/phone", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const salesmanId = id.parse(c.req.param("id"));
  const { phone } = z.object({ phone: z.string().min(1) }).parse(await c.req.json());
  const normalized = cleanIndianPhone(phone);
  ensure(normalized, "Invalid Indian mobile number. Please enter a 10-digit mobile number.", "VALIDATION");
  const raw10 = normalized.startsWith("91") && normalized.length === 12 ? normalized.slice(2) : normalized;
  await db.execute(sql`update salesmen set
phone = ${ normalized },
details = jsonb_set(coalesce(details, '{}':: jsonb), '{phone}', ${ JSON.stringify(raw10) }:: jsonb)
    where org = ${ a.org } and id = ${ salesmanId } `);
  return c.json({ id: salesmanId, phone: normalized });
});

// Quick phone-only update for employee (used by WhatsApp Share modal)
app.patch("/api/v1/employees/:id/phone", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const eid = id.parse(c.req.param("id"));
  const { phone } = z.object({ phone: z.string().min(1) }).parse(await c.req.json());
  const normalized = cleanIndianPhone(phone);
  ensure(normalized, "Invalid Indian mobile number. Please enter a 10-digit mobile number.", "VALIDATION");
  await db.execute(sql`update employees set phone = ${ normalized } where org = ${ a.org } and id = ${ eid } `);
  return c.json({ id: eid, phone: normalized });
});

// ---- EMPLOYEES CRUD ----
app.get("/api/v1/employees", async (c) => {
  const a = c.get("actor");
  const list = await rows(db, sql`select id, name, role, phone, active, created_at from employees where org = ${ a.org } order by name asc`);
  return c.json(list);
});
app.post("/api/v1/employees", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = z.object({
    name: z.string().min(1).max(200),
    role: z.string().default(""),
    phone: z.string().nullable().optional(),
  }).parse(await c.req.json());
  let normalizedPhone: string | null = null;
  if (p.phone && p.phone.trim() !== "") {
    normalizedPhone = cleanIndianPhone(p.phone);
    ensure(normalizedPhone, "Invalid Indian mobile number. Please enter a 10-digit mobile number.", "VALIDATION");
  }
  const [row] = await rows(db, sql`insert into employees(org, name, role, phone) values(${ a.org }, ${ p.name }, ${ p.role }, ${ normalizedPhone }) returning id, name, role, phone, active`);
  return c.json(row, 201);
});
app.patch("/api/v1/employees/:id", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const eid = id.parse(c.req.param("id"));
  const p = z.object({
    name: z.string().min(1).max(200).optional(),
    role: z.string().optional(),
    phone: z.string().nullable().optional(),
    active: z.boolean().optional(),
  }).parse(await c.req.json());
  let normalizedPhone: string | null | undefined = undefined;
  if (p.phone !== undefined) {
    if (p.phone === null || p.phone.trim() === "") {
      normalizedPhone = null;
    } else {
      normalizedPhone = cleanIndianPhone(p.phone);
      ensure(normalizedPhone, "Invalid Indian mobile number. Please enter a 10-digit mobile number.", "VALIDATION");
    }
  }
  await db.execute(sql`update employees set
name = coalesce(${ p.name ?? null }, name),
  role = coalesce(${ p.role ?? null }, role),
  phone = ${ normalizedPhone !== undefined ? normalizedPhone : sql`phone` },
active = coalesce(${ p.active ?? null }, active)
    where id = ${ eid } and org = ${ a.org } `);
  return c.json({ id: eid });
});

// ---- FOODS SALESMEN CRUD ----
app.get("/api/v1/foods-salesmen", async (c) => {
  const a = c.get("actor");
  const list = await rows(db, sql`select id, name, territory, phone, active, created_at from foods_salesmen where org = ${ a.org } order by name asc`);
  return c.json(list);
});
app.post("/api/v1/foods-salesmen", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = z.object({
    name: z.string().min(1).max(200),
    territory: z.string().optional(),
    phone: z.string().nullable().optional(),
  }).parse(await c.req.json());
  let normalizedPhone: string | null = null;
  if (p.phone && p.phone.trim() !== "") {
    normalizedPhone = cleanIndianPhone(p.phone);
    ensure(normalizedPhone, "Invalid Indian mobile number. Please enter a 10-digit mobile number.", "VALIDATION");
  }
  const [row] = await rows(db, sql`insert into foods_salesmen(org, name, territory, phone) values(${ a.org }, ${ p.name }, ${ p.territory ?? null }, ${ normalizedPhone }) returning id, name, territory, phone, active`);
  return c.json(row, 201);
});
app.patch("/api/v1/foods-salesmen/:id", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const fid = id.parse(c.req.param("id"));
  const p = z.object({
    name: z.string().min(1).max(200).optional(),
    territory: z.string().optional(),
    phone: z.string().nullable().optional(),
    active: z.boolean().optional(),
  }).parse(await c.req.json());
  let normalizedPhone: string | null | undefined = undefined;
  if (p.phone !== undefined) {
    if (p.phone === null || p.phone.trim() === "") {
      normalizedPhone = null;
    } else {
      normalizedPhone = cleanIndianPhone(p.phone);
      ensure(normalizedPhone, "Invalid Indian mobile number. Please enter a 10-digit mobile number.", "VALIDATION");
    }
  }
  await db.execute(sql`update foods_salesmen set
name = coalesce(${ p.name ?? null }, name),
  territory = coalesce(${ p.territory ?? null }, territory),
  phone = ${ normalizedPhone !== undefined ? normalizedPhone : sql`phone` },
active = coalesce(${ p.active ?? null }, active)
    where id = ${ fid } and org = ${ a.org } `);
  return c.json({ id: fid });
});

// ---- PRODUCT PACK/PCS CRUD ----
app.get("/api/v1/product-pack-pcs", async (c) => {
  const a = c.get("actor");
  const list = await rows(db, sql`select id, product_id, pcs_per_pack, updated_at from product_pack_pcs where org = ${ a.org } `);
  return c.json(list);
});
app.post("/api/v1/product-pack-pcs", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = z.object({
    productId: id,
    pcsPerPack: z.number().int().min(1).max(10000),
  }).parse(await c.req.json());
  const [row] = await rows(db, sql`
    insert into product_pack_pcs(org, product_id, pcs_per_pack)
values(${ a.org }, ${ p.productId }, ${ p.pcsPerPack })
    on conflict(org, product_id) do update set pcs_per_pack = excluded.pcs_per_pack, updated_at = now()
    returning id, product_id, pcs_per_pack`);
  return c.json(row);
});

app.post("/api/v1/report-export-audit", async (c) => {
  const a = c.get("actor");
  const p = z
    .object({
      name: z.enum([
        "transactions",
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
        "manager_cash",
        "online_verification",
      ]),
      from: dateSchema,
      to: dateSchema,
      offset: z.number().int().nonnegative(),
      count: z.number().int().min(0).max(100),
    })
    .strict()
    .parse(await c.req.json());
  await db.transaction((t) =>
    auditEvent(t, a, "displayed_page_export_requested", p.name, p),
  );
  return c.json({ id: crypto.randomUUID() });
});

app.post("/api/v1/online-transactions/batch-recheck", async (c) => {
  const a = c.get("actor");
  const p = z
    .object({
      documentIds: z.array(z.string().uuid()).min(1).max(500),
      recheck: z.boolean().default(true),
    })
    .parse(await c.req.json());

  await db.transaction(async (t) => {
    for (const docId of p.documentIds) {
      if (p.recheck) {
        await t.execute(sql`
          insert into online_rechecks(org, document_id, rechecked, rechecked_by, rechecked_at)
values(${ a.org }, ${ docId }:: uuid, true, ${ a.email || a.id }, now())
          on conflict(org, document_id) do update set
            rechecked = true,
  rechecked_by = excluded.rechecked_by,
  rechecked_at = now()
    `);
      } else {
        await t.execute(sql`
delete from online_rechecks
          where org = ${ a.org } and document_id = ${ docId }:: uuid
  `);
      }
    }
    await auditEvent(t, a, "online_transactions_rechecked", p.documentIds[0] ?? a.org, {
      count: p.documentIds.length,
      recheck: p.recheck,
    });
  });

  return c.json({ success: true, count: p.documentIds.length });
});

app.post("/api/v1/stock/sync/preview", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const body = z
    .object({
      csvText: z.string().min(10).max(5 * 1024 * 1024),
    })
    .strict()
    .parse(await c.req.json());

  let parsed;
  try {
    parsed = parseItcStockCsv(body.csvText);
  } catch (err) {
    return c.json(
      {
        code: "INVALID_CSV",
        message: err instanceof Error ? err.message : "Failed to parse ITC CSV",
      },
      400,
    );
  }

  const existingProducts = await rows<{
    id: string;
    code: string;
    name: string;
    category: string;
    active: boolean;
    latest_mrp: string | null;
    replaces_product_id: string | null;
    stock_qty_pac: string;
    damage_qty_pac: string;
    rate: string | null;
    unit: string | null;
    base_unit: string | null;
    conversion: string | null;
    basis: string | null;
  }>(
    db,
    sql`
      select p.id, p.code, p.name, p.category, p.active, p.latest_mrp::text, p.replaces_product_id,
        coalesce(st.stock_qty_pac, 0)::text stock_qty_pac,
        coalesce(st.damage_qty_pac, 0)::text damage_qty_pac,
        c.rate::text, c.unit, c.base_unit, c.conversion::text, c.basis::text
      from products p
      left join lateral (
        select coalesce(sum(qty_pac), 0) stock_qty_pac, coalesce(sum(damage_qty_pac), 0) damage_qty_pac
        from stock_movements sm where sm.org = p.org and sm.product_id = p.id
      ) st on true
      left join lateral (
        select rate, unit, base_unit, conversion, basis
        from product_configurations x
        where x.org = p.org and x.product_id = p.id and x.effective_date <= ${businessDate()}
        order by effective_date desc, created_at desc limit 1
      ) c on true
      where p.org = ${a.org}
        and p.code not in ('DEMO-A', 'DEMO-B', 'DEMO-C')
        and coalesce(p.category, 'CG-01 CIGARETTE') in ('CG-01 CIGARETTE', 'cigarette')
      order by p.code
    `,
  );

  const byCode = new Map<string, (typeof existingProducts)[number]>();
  for (const prod of existingProducts) {
    byCode.set(prod.code.trim().toUpperCase(), prod);
  }

  const items = parsed.rows.map((row) => {
    const match = byCode.get(row.itemCode.trim().toUpperCase());
    if (match) {
      const currentStockPac = D(match.stock_qty_pac || "0").toFixed();
      const currentDamagePac = D(match.damage_qty_pac || "0").toFixed();
      const qtyDiffPac = D(row.saleableQtyPac).minus(currentStockPac).toFixed();
      const damageDiffPac = D(row.damageQtyPac).minus(currentDamagePac).toFixed();
      const mrpChanged =
        Boolean(row.mrp) &&
        Boolean(match.latest_mrp) &&
        !D(row.mrp!).eq(match.latest_mrp!);

      return {
        status: "matched" as const,
        itemCode: row.itemCode,
        itemDescription: row.itemDescription,
        itemStatus: row.itemStatus,
        mrp: row.mrp,
        baseUomQty: row.baseUomQty,
        excelSaleablePac: row.saleableQtyPac,
        excelDamagePac: row.damageQtyPac,
        existingProductId: match.id,
        existingCode: match.code,
        existingName: match.name,
        existingRate: match.rate,
        currentStockPac,
        currentDamagePac,
        currentMrp: match.latest_mrp,
        qtyDiffPac,
        damageDiffPac,
        mrpChanged,
      };
    }
    return {
      status: "new_code" as const,
      itemCode: row.itemCode,
      itemDescription: row.itemDescription,
      itemStatus: row.itemStatus,
      mrp: row.mrp,
      baseUomQty: row.baseUomQty,
      excelSaleablePac: row.saleableQtyPac,
      excelDamagePac: row.damageQtyPac,
      existingProductId: null,
      existingCode: null,
      existingName: null,
      existingRate: null,
      currentStockPac: "0",
      currentDamagePac: "0",
      currentMrp: null,
      qtyDiffPac: row.saleableQtyPac,
      damageDiffPac: row.damageQtyPac,
      mrpChanged: false,
    };
  });

  const seenCodes = new Set(
    parsed.rows.map((r) => r.itemCode.trim().toUpperCase()),
  );

  const missingItems = existingProducts
    .filter(
      (prod) =>
        !seenCodes.has(prod.code.trim().toUpperCase()) &&
        (D(prod.stock_qty_pac || "0").gt(0) || D(prod.damage_qty_pac || "0").gt(0)),
    )
    .map((match) => {
      const currentStockPac = D(match.stock_qty_pac || "0").toFixed();
      const currentDamagePac = D(match.damage_qty_pac || "0").toFixed();
      return {
        status: "missing_from_csv" as const,
        itemCode: match.code,
        itemDescription: match.name,
        itemStatus: match.active ? "ACTIVE" : "INACTIVE",
        mrp: match.latest_mrp,
        baseUomQty: "0",
        excelSaleablePac: "0",
        excelDamagePac: "0",
        existingProductId: match.id,
        existingCode: match.code,
        existingName: match.name,
        existingRate: match.rate,
        currentStockPac,
        currentDamagePac,
        currentMrp: match.latest_mrp,
        qtyDiffPac: D(0).minus(currentStockPac).toFixed(),
        damageDiffPac: D(0).minus(currentDamagePac).toFixed(),
        mrpChanged: false,
      };
    });

  const allItems = [...items, ...missingItems];

  return c.json({
    asOnDate: parsed.asOnDate,
    warehouse: parsed.warehouse,
    totalParsed: items.length,
    matchedCount: items.filter((i) => i.status === "matched").length,
    newCodesCount: items.filter((i) => i.status === "new_code").length,
    mrpChangesCount: items.filter((i) => i.mrpChanged).length,
    missingFromCsvCount: missingItems.length,
    items: allItems,
  });
});

app.post("/api/v1/stock/sync/commit", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = stockSyncCommitSchema.parse(await c.req.json());

  const result = await db.transaction(async (t) => {
    await lock(t, a.org);
    await checkDate(t, a, p.date, "stock_sync");
    const batchId = crypto.randomUUID();
    let newProductsLinked = 0;
    let newProductsCreated = 0;
    let mrpChangesCount = 0;
    let movementsPosted = 0;

    await t.execute(sql`
      insert into stock_sync_batches(id, org, business_date, source_filename, as_on_date, warehouse, total_items, actor)
      values(${batchId}, ${a.org}, ${p.date}, ${p.sourceFilename ?? null}, ${p.asOnDate ?? null}, ${p.warehouse ?? null}, ${p.items.length}, ${a.id})
    `);

    for (const item of p.items) {
      if (item.action === "skip") continue;

      if (item.action === "update") {
        const [prod] = await rows<{ id: string; latest_mrp: string | null }>(
          t,
          sql`select id, latest_mrp::text from products where org=${a.org} and upper(trim(code))=upper(trim(${item.itemCode})) limit 1`,
        );
        if (!prod) continue;

        if (item.mrp) {
          if (prod.latest_mrp && !D(item.mrp).eq(prod.latest_mrp)) {
            mrpChangesCount++;
          }
          await t.execute(
            sql`update products set latest_mrp=${item.mrp} where org=${a.org} and id=${prod.id}`,
          );
        }

        const [cur] = await rows<{ stock_qty_pac: string; damage_qty_pac: string }>(
          t,
          sql`select coalesce(sum(qty_pac), 0)::text stock_qty_pac, coalesce(sum(damage_qty_pac), 0)::text damage_qty_pac from stock_movements where org=${a.org} and product_id=${prod.id}`,
        );
        const diffSaleable = D(item.saleableQtyPac).minus(cur?.stock_qty_pac || "0");
        const diffDamage = D(item.damageQtyPac || "0").minus(cur?.damage_qty_pac || "0");
        if (!diffSaleable.isZero() || !diffDamage.isZero()) {
          await t.execute(sql`
            insert into stock_movements(org, product_id, movement_type, business_date, qty_pac, damage_qty_pac, mrp, sync_batch_id, note, actor)
            values(${a.org}, ${prod.id}, 'morning_sync', ${p.date}, ${diffSaleable.toFixed()}, ${diffDamage.toFixed()}, ${item.mrp ?? null}, ${batchId}, ${p.asOnDate ? `Morning ITC Sync (${p.asOnDate})` : "Morning ITC Sync"}, ${a.id})
          `);
          movementsPosted++;
        }
      } else if (item.action === "link_replaces") {
        ensure(item.replacesProductId, "Replacement product must be selected to link");
        const [replaced] = await rows<{
          id: string;
          category: string;
          itc_multiple: string | null;
          is_focus_brand: boolean;
          unit: string;
          base_unit: string;
          conversion: string;
          basis: string;
          rate: string;
          fractional: boolean;
        }>(
          t,
          sql`
            select p.id, p.category, p.itc_multiple::text, p.is_focus_brand,
              coalesce(c.unit, 'PAC') unit, coalesce(c.base_unit, 'PAC') base_unit,
              coalesce(c.conversion::text, '1') conversion, coalesce(c.basis::text, '1') basis,
              coalesce(c.rate::text, '0') rate, coalesce(c.fractional, false) fractional
            from products p
            left join lateral (
              select * from product_configurations x
              where x.org = p.org and x.product_id = p.id and x.effective_date <= ${p.date}
              order by effective_date desc, created_at desc limit 1
            ) c on true
            where p.org = ${a.org} and p.id = ${item.replacesProductId!}
          `,
        );
        ensure(replaced, "Target product to replace was not found", "NOT_FOUND", 404);

        const [existingCode] = await rows<{ id: string }>(
          t,
          sql`select id from products where org=${a.org} and upper(trim(code))=upper(trim(${item.itemCode})) limit 1`,
        );
        const newId = existingCode?.id ?? crypto.randomUUID();
        if (!existingCode) {
          await t.execute(sql`
            insert into products(id, org, code, name, category, itc_multiple, is_focus_brand, replaces_product_id, latest_mrp)
            values(${newId}, ${a.org}, ${item.itemCode}, ${item.itemDescription}, ${replaced.category}, ${replaced.itc_multiple}, ${replaced.is_focus_brand}, ${replaced.id}, ${item.mrp ?? null})
          `);
          await t.execute(sql`
            insert into product_configurations(org, product_id, effective_date, unit, base_unit, conversion, basis, rate, fractional, confirmed)
            values(${a.org}, ${newId}, ${p.date}, ${item.unit ?? replaced.unit}, ${item.baseUnit ?? replaced.base_unit}, ${item.conversion ?? replaced.conversion}, ${item.basis ?? replaced.basis}, ${item.rate ?? replaced.rate}, ${replaced.fractional}, true)
          `);
          newProductsLinked++;
        }

        const [cur] = await rows<{ stock_qty_pac: string; damage_qty_pac: string }>(
          t,
          sql`select coalesce(sum(qty_pac), 0)::text stock_qty_pac, coalesce(sum(damage_qty_pac), 0)::text damage_qty_pac from stock_movements where org=${a.org} and product_id=${newId}`,
        );
        const diffSaleable = D(item.saleableQtyPac).minus(cur?.stock_qty_pac || "0");
        const diffDamage = D(item.damageQtyPac || "0").minus(cur?.damage_qty_pac || "0");
        if (!diffSaleable.isZero() || !diffDamage.isZero()) {
          await t.execute(sql`
            insert into stock_movements(org, product_id, movement_type, business_date, qty_pac, damage_qty_pac, mrp, sync_batch_id, note, actor)
            values(${a.org}, ${newId}, 'opening', ${p.date}, ${diffSaleable.toFixed()}, ${diffDamage.toFixed()}, ${item.mrp ?? null}, ${batchId}, ${`Linked as replacement for ${replaced.id}`}, ${a.id})
          `);
          movementsPosted++;
        }
      } else if (item.action === "create_new") {
        const [existingCode] = await rows<{ id: string }>(
          t,
          sql`select id from products where org=${a.org} and upper(trim(code))=upper(trim(${item.itemCode})) limit 1`,
        );
        const newId = existingCode?.id ?? crypto.randomUUID();
        if (!existingCode) {
          await t.execute(sql`
            insert into products(id, org, code, name, category, latest_mrp)
            values(${newId}, ${a.org}, ${item.itemCode}, ${item.itemDescription}, ${item.category ?? "CG-01 CIGARETTE"}, ${item.mrp ?? null})
          `);
          const rateVal = item.rate ?? item.mrp ?? "0";
          await t.execute(sql`
            insert into product_configurations(org, product_id, effective_date, unit, base_unit, conversion, basis, rate, fractional, confirmed)
            values(${a.org}, ${newId}, ${p.date}, ${item.unit ?? "m"}, ${item.baseUnit ?? "m"}, ${item.conversion ?? "1"}, ${item.basis ?? "1"}, ${rateVal}, true, ${Boolean(item.rate)})
          `);
          newProductsCreated++;
        }

        const [cur] = await rows<{ stock_qty_pac: string; damage_qty_pac: string }>(
          t,
          sql`select coalesce(sum(qty_pac), 0)::text stock_qty_pac, coalesce(sum(damage_qty_pac), 0)::text damage_qty_pac from stock_movements where org=${a.org} and product_id=${newId}`,
        );
        const diffSaleable = D(item.saleableQtyPac).minus(cur?.stock_qty_pac || "0");
        const diffDamage = D(item.damageQtyPac || "0").minus(cur?.damage_qty_pac || "0");
        if (!diffSaleable.isZero() || !diffDamage.isZero()) {
          await t.execute(sql`
            insert into stock_movements(org, product_id, movement_type, business_date, qty_pac, damage_qty_pac, mrp, sync_batch_id, note, actor)
            values(${a.org}, ${newId}, 'opening', ${p.date}, ${diffSaleable.toFixed()}, ${diffDamage.toFixed()}, ${item.mrp ?? null}, ${batchId}, 'Added via Morning ITC Sync', ${a.id})
          `);
          movementsPosted++;
        }
      }
    }

    await t.execute(sql`
      update stock_sync_batches
      set new_products_linked = ${newProductsLinked}, new_products_created = ${newProductsCreated}, mrp_changes_count = ${mrpChangesCount}
      where id = ${batchId}
    `);

    await auditEvent(t, a, "stock_sync_commit", batchId, {
      date: p.date,
      totalItems: p.items.length,
      newProductsLinked,
      newProductsCreated,
      mrpChangesCount,
      movementsPosted,
    });

    return {
      batchId,
      newProductsLinked,
      newProductsCreated,
      mrpChangesCount,
      movementsPosted,
    };
  });

  return c.json(result, 201);
});

app.post("/api/v1/stock/adjustment", async (c) => {
  const a = c.get("actor");
  ownerOrManager(a);
  const p = stockAdjustmentSchema.parse(await c.req.json());

  const result = await db.transaction(async (t) => {
    await lock(t, a.org);
    await checkDate(t, a, p.date, "stock_adjustment");
    const [prod] = await rows<{ id: string; code: string; name: string }>(
      t,
      sql`select id, code, name from products where org=${a.org} and id=${p.productId}`,
    );
    ensure(prod, "Product not found", "NOT_FOUND", 404);
    ensure(
      !D(p.qtyPac).isZero() || !D(p.damageQtyPac).isZero(),
      "Quantity or damage quantity must be non-zero",
    );

    const [inserted] = await rows<{ id: string }>(
      t,
      sql`
        insert into stock_movements(org, product_id, movement_type, business_date, qty_pac, damage_qty_pac, note, actor)
        values(${a.org}, ${p.productId}, ${p.movementType}, ${p.date}, ${D(p.qtyPac).toFixed()}, ${D(p.damageQtyPac).toFixed()}, ${p.note || null}, ${a.id})
        returning id
      `,
    );
    await auditEvent(t, a, "stock_adjustment", String(inserted.id), p);
    return { id: inserted.id };
  });

  return c.json(result, 201);
});
