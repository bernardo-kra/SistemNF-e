import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { civilDate } from "../../shared/finance-planner.mjs";
import { allowedKeys, inputRecord, requireUuid } from "./customers.js";
import { conflict, invalidInput, notFound } from "./errors.js";
import { accountBalance, audit, cents, financeNeed, financialDay, integer, record, text, type FinanceAccess, type FinanceRecord } from "./finance.js";

type Json = Record<string, any>;
// Categorias fixas para o DRE simples; "purchase" é mercadoria para revenda.
export const payableCategories = ["purchase", "rent", "payroll", "taxes", "utilities", "services", "marketing", "fees", "other"] as const;

const payableInstallmentQuery = `SELECT i.id,i.payable_id,i.number,i.count,i.amount_cents::text,i.due::text,i.created_at,
  p.payee,p.category,p.description,p.purchase_id,p.source_label,COALESCE(x.paid,0)::text AS paid_cents
  FROM finance_payable_installments i JOIN finance_payables p ON p.id=i.payable_id
  LEFT JOIN (SELECT installment_id,sum(amount_cents) AS paid FROM finance_payable_payments GROUP BY installment_id) x ON x.installment_id=i.id`;

function installmentDto(row: Json, asOf: string) {
  const amountCents = cents(row.amount_cents), paidCents = cents(row.paid_cents), balanceCents = integer(amountCents - paidCents);
  return { id: row.id, payableId: row.payable_id, payee: row.payee, category: row.category, description: row.description, purchaseId: row.purchase_id, sourceLabel: row.source_label,
    number: row.number, count: row.count, due: row.due, amountCents, paidCents, balanceCents, status: balanceCents === 0 ? "paid" : row.due < asOf ? "overdue" : "open" };
}

export function projectPayable(kind: "payable" | "payablePayment", row: Json): FinanceRecord {
  if (kind === "payable") return record("payable", row, { payee: row.payee, category: row.category, description: row.description, purchaseId: row.purchase_id, sourceLabel: row.source_label, totalCents: cents(row.total_cents) });
  return record("payablePayment", { ...row, created_at: row.at, created_by: row.actor_id }, { installmentId: row.installment_id, accountId: row.account_id, shiftId: row.shift_id, amountCents: cents(row.amount_cents), reference: row.reference, at: row.at.toISOString() });
}

export async function applyPayable(client: PoolClient, access: FinanceAccess, now: Date, type: string, data: Json): Promise<FinanceRecord> {
  financeNeed(access, "finance.payables.manage");
  if (type === "payable.create") {
    allowedKeys(data, ["payee", "category", "description", "purchaseId", "installments"]);
    const payee = text(data.payee, 160), description = text(data.description ?? "", 300, true);
    if (!payableCategories.includes(data.category)) throw invalidInput("Escolha a categoria.");
    if (!Array.isArray(data.installments) || !data.installments.length || data.installments.length > 60) throw invalidInput("Informe de 1 a 60 parcelas.");
    let previous = "", totalCents = 0;
    const rows = data.installments.map((raw: unknown, index: number) => {
      const line = inputRecord(raw); allowedKeys(line, ["amountCents", "due"]);
      let due: string; try { due = civilDate(line.due); } catch { throw invalidInput("Confira os vencimentos."); }
      if (due < previous) throw invalidInput("Mantenha os vencimentos em ordem."); previous = due;
      const amount = integer(line.amountCents, 1); totalCents = integer(totalCents + amount);
      return { id: randomUUID(), number: index + 1, count: data.installments.length, amount_cents: amount, due };
    });
    let purchaseId: string | null = null, sourceLabel: string | null = null;
    if (data.purchaseId !== undefined) {
      purchaseId = requireUuid(data.purchaseId);
      const purchase = (await client.query("SELECT body FROM operational_records WHERE entity_type='purchase' AND id=$1", [purchaseId])).rows[0]; if (!purchase) throw notFound();
      if ((await client.query("SELECT 1 FROM finance_payables WHERE purchase_id=$1", [purchaseId])).rowCount) throw conflict();
      sourceLabel = `Compra ${purchase.body.number}`;
    }
    const id = randomUUID();
    await client.query("INSERT INTO finance_payables(id,payee,category,description,purchase_id,source_label,total_cents,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [id, payee, data.category, description, purchaseId, sourceLabel, totalCents, now, access.actorId]);
    await client.query("INSERT INTO finance_payable_installments SELECT x.id,$1,x.number,x.count,x.amount_cents,x.due,$2 FROM jsonb_to_recordset($3::jsonb) AS x(id uuid,number integer,count integer,amount_cents bigint,due date)", [id, now, JSON.stringify(rows)]);
    const result = projectPayable("payable", (await client.query("SELECT * FROM finance_payables WHERE id=$1", [id])).rows[0]); await audit(client, access, result, type, now); return result;
  }
  if (type === "payable.pay") {
    allowedKeys(data, ["installmentId", "amountCents", "accountId", "reference"]);
    const installmentId = requireUuid(data.installmentId), amount = integer(data.amountCents, 1), accountId = requireUuid(data.accountId), reference = text(data.reference ?? "", 160, true);
    const row = (await client.query(`${payableInstallmentQuery} WHERE i.id=$1`, [installmentId])).rows[0]; if (!row) throw notFound();
    if (amount > cents(row.amount_cents) - cents(row.paid_cents)) throw conflict();
    const account = (await client.query("SELECT * FROM finance_accounts WHERE id=$1 AND active=true", [accountId])).rows[0]; if (!account) throw conflict();
    let shiftId: string | null = null;
    if (account.type === "cash") {
      const shift = (await client.query("SELECT * FROM finance_shifts WHERE account_id=$1 AND status='open'", [accountId])).rows[0];
      if (!shift || shift.opened_by !== access.actorId || financialDay(shift.opened_at) !== financialDay(now) || +shift.opened_at > +now) throw conflict();
      shiftId = shift.id;
    }
    if (await accountBalance(client, accountId) < amount) throw conflict();
    const id = randomUUID();
    await client.query("INSERT INTO finance_payable_payments(id,installment_id,account_id,shift_id,amount_cents,reference,at,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [id, installmentId, accountId, shiftId, amount, reference || `Pagamento ${row.payee}`, now, access.actorId]);
    await client.query("INSERT INTO finance_movements(id,account_id,payable_payment_id,shift_id,amount_cents,at) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), accountId, id, shiftId, -amount, now]);
    const result = projectPayable("payablePayment", (await client.query("SELECT * FROM finance_payable_payments WHERE id=$1", [id])).rows[0]); await audit(client, access, result, type, now); return result;
  }
  throw invalidInput();
}

export async function payableEntity(client: PoolClient, kind: "payable" | "payablePayment", id: string) {
  const row = (await client.query(`SELECT * FROM ${kind === "payable" ? "finance_payables" : "finance_payable_payments"} WHERE id=$1`, [requireUuid(id)])).rows[0];
  if (!row) throw notFound(); return projectPayable(kind, row);
}

const monthStart = (month: string) => `${month}-01`;
function nextMonth(month: string) { const [year, m] = month.split("-").map(Number); return new Date(Date.UTC(year, m, 1, 12)).toISOString().slice(0, 7); }

export async function readPayables(client: PoolClient, resource: string, query: Json, asOf: string, page: { limit: number; offset: number }): Promise<Json> {
  if (resource === "payables") {
    const status = query.status ?? "open", q = query.q === undefined ? "" : text(query.q, 100, true);
    if (!["all", "open", "overdue", "paid"].includes(status)) throw invalidInput();
    const filter = status === "open" ? "WHERE x.balance>0" : status === "overdue" ? "WHERE x.balance>0 AND x.due<$2" : status === "paid" ? "WHERE x.balance=0" : "";
    const base = `SELECT *,amount_cents::bigint-paid_cents::bigint AS balance FROM (${payableInstallmentQuery} WHERE strpos(lower(p.payee),lower($1))>0) y`;
    const values = status === "overdue" ? [q, asOf] : [q];
    const count = (await client.query(`SELECT count(*)::int AS total FROM (${base}) x ${filter}`, values)).rows[0].total;
    const rows = (await client.query(`SELECT * FROM (${base}) x ${filter} ORDER BY x.due,x.created_at,x.payable_id,x.number LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, page.limit, page.offset])).rows;
    return { items: rows.map((row) => installmentDto(row, asOf)), total: count, ...page, asOf };
  }
  if (resource === "cashflow") {
    let from: string, to: string; try { from = civilDate(query.from); to = civilDate(query.to); } catch { throw invalidInput("Informe o período."); }
    const days = Math.round((+new Date(`${to}T12:00:00Z`) - +new Date(`${from}T12:00:00Z`)) / 86400000) + 1;
    if (days < 1 || days > 366) throw invalidInput("Escolha até 366 dias.");
    const opening = cents((await client.query("SELECT COALESCE(sum(amount_cents),0)::text AS v FROM finance_movements")).rows[0].v);
    const sum = async (sql: string) => new Map((await client.query(sql, [from, to])).rows.map((row) => [row.day, cents(row.v)]));
    const receivables = await sum(`SELECT i.due::text AS day,sum(i.amount_cents-COALESCE(a.paid,0))::text AS v FROM finance_installments i LEFT JOIN (SELECT installment_id,sum(amount_cents) paid FROM finance_effective_allocations GROUP BY installment_id) a ON a.installment_id=i.id WHERE i.due BETWEEN $1 AND $2 GROUP BY 1`);
    const cards = await sum(`SELECT r.due::text AS day,sum(r.net_cents)::text AS v FROM finance_card_receivables r JOIN finance_card_sales s ON s.id=r.card_sale_id LEFT JOIN finance_card_settlements t ON t.receivable_id=r.id LEFT JOIN finance_reversals v ON v.payment_id=s.payment_id WHERE t.receivable_id IS NULL AND v.payment_id IS NULL AND r.due BETWEEN $1 AND $2 GROUP BY 1`);
    const payables = await sum(`SELECT i.due::text AS day,sum(i.amount_cents-COALESCE(x.paid,0))::text AS v FROM finance_payable_installments i LEFT JOIN (SELECT installment_id,sum(amount_cents) paid FROM finance_payable_payments GROUP BY installment_id) x ON x.installment_id=i.id WHERE i.due BETWEEN $1 AND $2 GROUP BY 1`);
    const overdueReceivables = cents((await client.query(`SELECT COALESCE(sum(i.amount_cents-COALESCE(a.paid,0)),0)::text AS v FROM finance_installments i LEFT JOIN (SELECT installment_id,sum(amount_cents) paid FROM finance_effective_allocations GROUP BY installment_id) a ON a.installment_id=i.id WHERE i.due<$1`, [asOf])).rows[0].v);
    const overduePayables = cents((await client.query(`SELECT COALESCE(sum(i.amount_cents-COALESCE(x.paid,0)),0)::text AS v FROM finance_payable_installments i LEFT JOIN (SELECT installment_id,sum(amount_cents) paid FROM finance_payable_payments GROUP BY installment_id) x ON x.installment_id=i.id WHERE i.due<$1`, [asOf])).rows[0].v);
    let balance = opening; const out = [];
    for (let i = 0; i < days; i++) {
      const date = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)) + i, 12)).toISOString().slice(0, 10);
      const receivablesCents = receivables.get(date) ?? 0, cardCents = cards.get(date) ?? 0, payablesCents = payables.get(date) ?? 0;
      balance = integer(balance + receivablesCents + cardCents - payablesCents, -Number.MAX_SAFE_INTEGER);
      out.push({ date, receivablesCents, cardCents, payablesCents, balanceCents: balance });
    }
    return { from, to, asOf, openingCents: opening, overdue: { receivablesCents: overdueReceivables, payablesCents: overduePayables }, days: out };
  }
  if (resource === "dre") {
    // Resultado simples: vendas e serviços do mês, menos custo das mercadorias, taxas de cartão e despesas pagas.
    const month = query.month === undefined ? asOf.slice(0, 7) : typeof query.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(query.month) ? query.month : (() => { throw invalidInput(); })();
    const range = [monthStart(month), monthStart(nextMonth(month))];
    const inMonth = (column: string) => `${column} >= ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo') AND ${column} < ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo')`;
    const sales = (await client.query(`SELECT body FROM operational_records WHERE entity_type='sale' AND ${inMonth("created_at")}`, range)).rows;
    let salesCents = 0, costOfGoodsCents = 0, missingCostItems = 0;
    for (const { body } of sales) {
      salesCents = integer(salesCents + (body.totalCents ?? 0));
      for (const item of body.items ?? []) { const cost = body.costSnapshot?.[item.productId]; if (Number.isSafeInteger(cost)) costOfGoodsCents = integer(costOfGoodsCents + cost * item.quantity); else missingCostItems++; }
    }
    const servicesCents = cents((await client.query(`SELECT COALESCE(sum(principal_cents),0)::text AS v FROM finance_agreements WHERE source_type='order' AND ${inMonth("created_at")}`, range)).rows[0].v);
    const cardFeesCents = cents((await client.query(`SELECT COALESCE(sum(s.gross_cents-s.net_cents),0)::text AS v FROM finance_card_sales s WHERE NOT EXISTS (SELECT 1 FROM finance_reversals v WHERE v.payment_id=s.payment_id) AND ${inMonth("s.created_at")}`, range)).rows[0].v);
    const expenseRows = (await client.query(`SELECT p.category,sum(x.amount_cents)::text AS v FROM finance_payable_payments x JOIN finance_payable_installments i ON i.id=x.installment_id JOIN finance_payables p ON p.id=i.payable_id WHERE ${inMonth("x.at")} GROUP BY 1`, range)).rows;
    const expenses: Record<string, number> = Object.fromEntries(expenseRows.map((row) => [row.category, cents(row.v)]));
    const expensesCents = integer(Object.values(expenses).reduce((a, b) => a + b, 0));
    return { month, salesCents, servicesCents, costOfGoodsCents, missingCostItems, cardFeesCents, expenses, expensesCents,
      resultCents: integer(salesCents + servicesCents - costOfGoodsCents - cardFeesCents - expensesCents, -Number.MAX_SAFE_INTEGER), asOf };
  }
  throw notFound();
}
