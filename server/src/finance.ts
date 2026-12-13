import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { planCardReceivables, planInstallments, type AgreementTerms, type CardPlan } from "../../shared/finance-planner.mjs";
import { allowedKeys, inputRecord, requireUuid } from "./customers.js";
import { ApiError, conflict, forbidden, invalidInput, notFound, unavailable } from "./errors.js";
import type { Permission } from "./permissions.js";
import { applyPayable, payableEntity, readPayables } from "./payables.js";

type Json = Record<string, any>;
export type FinanceAccess = { tenantId: string; actorId: string; actorName?: string; tenantName?: string; pool: Pool; permissions: Permission[] };
export type FinanceKind = "account" | "shift" | "agreement" | "payment" | "card" | "cardFee" | "adjustment" | "payable" | "payablePayment" | "creditLimit";
export type FinanceRecord = { entity_type: FinanceKind; id: string; body: Json; version: number; created_at: Date; updated_at: Date; created_by: string; updated_by: string };
export const financeKinds: readonly string[] = ["account", "shift", "agreement", "payment", "card", "cardFee", "adjustment", "payable", "payablePayment", "creditLimit"];
export const financeCommands: Record<string, Permission> = { "account.create": "finance.accounts.manage", "shift.open": "finance.cash.manage", "shift.close": "finance.cash.manage", "agreement.create": "finance.agreements.create", "payment.receive": "finance.receive", "card.settle": "finance.receive", "payment.reverse": "finance.reverse", "cardFee.set": "finance.accounts.manage", "cash.adjust": "finance.cash.manage", "account.transfer": "finance.accounts.manage", "payable.create": "finance.payables.manage", "payable.pay": "finance.payables.manage", "creditLimit.set": "finance.accounts.manage" };
export function financeNeed(access: FinanceAccess, permission: Permission) { if (!access.permissions.includes(permission)) throw forbidden(); }
export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw invalidInput("Confira os valores informados.");
  return value as number;
}
export function cents(value: unknown) { return integer(Number(value)); }
export function text(value: unknown, max = 160, empty = false): string {
  if (typeof value !== "string" || value.includes("\u0000") || value.trim().length > max || (!empty && !value.trim())) throw invalidInput();
  return value.trim();
}
export function financialDay(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  return ["year", "month", "day"].map((key) => parts.find((part) => part.type === key)!.value).join("-");
}
export function record(kind: FinanceKind, row: Json, body: Json, version = 1): FinanceRecord {
  const at = row.created_at ?? row.opened_at ?? row.at;
  const actor = row.created_by ?? row.opened_by ?? row.actor_id;
  return { entity_type: kind, id: row.id, body, version, created_at: at, updated_at: row.closed_at ?? at, created_by: actor, updated_by: row.closed_by ?? actor };
}
function dto(row: FinanceRecord) { return { id: row.id, ...row.body, version: row.version, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), createdBy: row.created_by, updatedBy: row.updated_by }; }
export async function accountBalance(client: PoolClient, id: string) {
  return cents((await client.query("SELECT COALESCE(sum(amount_cents),0)::text AS balance FROM finance_movements WHERE account_id=$1", [id])).rows[0].balance);
}
export async function financeEntity(client: PoolClient, kind: string, id: string): Promise<FinanceRecord> {
  if (kind === "payable" || kind === "payablePayment") return payableEntity(client, kind, id);
  if (kind === "creditLimit") {
    const row = (await client.query("SELECT * FROM finance_credit_limits WHERE id=$1", [requireUuid(id)])).rows[0]; if (!row) throw notFound();
    return record("creditLimit", row, { customerId: row.customer_id, limitCents: row.limit_cents == null ? null : cents(row.limit_cents) });
  }
  if (kind === "card") {
    const row = (await client.query(`${cardQuery} WHERE r.id=$1`, [requireUuid(id)])).rows[0]; if (!row) throw notFound();
    return record("card", { id: row.id, created_at: row.created_at, created_by: row.created_by, closed_at: row.settled_at, closed_by: row.settled_by }, cardDto(row));
  }
  const tables: Record<string, string> = { account: "finance_accounts", shift: "finance_shifts", agreement: "finance_agreements", payment: "finance_payments", cardFee: "finance_card_fees", adjustment: "finance_adjustments" };
  const table = tables[kind];
  if (!table) throw notFound();
  const row = (await client.query(kind === "payment" ? `${paymentQuery} WHERE p.id=$1` : `SELECT * FROM ${table} WHERE id=$1`, [requireUuid(id)])).rows[0];
  if (!row) throw notFound();
  return projectFinance(kind, row, kind === "account" ? await accountBalance(client, row.id) : undefined);
}
function projectFinance(kind: string, row: Json, balanceCents = 0): FinanceRecord {
  if (kind === "account") return record("account", row, { name: row.name, type: row.type, active: row.active, balanceCents }, row.version);
  if (kind === "shift") return record("shift", row, { accountId: row.account_id, status: row.status, openedBy: row.opened_by, openedAt: row.opened_at.toISOString(), openingBalanceCents: cents(row.opening_balance_cents),
    ...(row.closed_at ? { closedAt: row.closed_at.toISOString(), closedBy: row.closed_by, countedCents: cents(row.counted_cents), expectedCents: cents(row.expected_cents), differenceCents: integer(Number(row.difference_cents), -Number.MAX_SAFE_INTEGER) } : {}) }, row.version);
  if (kind === "cardFee") return record("cardFee", row, cardFeeDto(row));
  if (kind === "adjustment") return record("adjustment", row, { kind: row.kind, accountId: row.account_id, targetAccountId: row.target_account_id, amountCents: cents(row.amount_cents), reason: row.reason, shiftId: row.shift_id, targetShiftId: row.target_shift_id, at: row.at.toISOString() });
  if (kind === "agreement") return record("agreement", row, { sourceType: row.source_type, sourceId: row.source_id, sourceLabel: row.source_label, customerId: row.customer_id, customerName: row.customer_name, principalCents: cents(row.principal_cents) });
  const reversal = row.reversal_at ? { reason: row.reversal_reason, at: row.reversal_at.toISOString(), by: row.reversal_by, shiftId: row.reversal_shift ?? null } : null;
  return record("payment", row, { reversal, customerId: row.customer_id, accountId: row.account_id, shiftId: row.shift_id, amountCents: cents(row.amount_cents), method: row.method, reference: row.reference, at: row.at.toISOString(), actorId: row.actor_id, receipt: row.receipt, allocations: row.receipt.allocations }, reversal ? 2 : 1);
}
export async function audit(client: PoolClient, access: FinanceAccess, row: FinanceRecord, action: string, now: Date, before: Json = {}) {
  const permitted = ["type", "status", "amountCents", "netCents", "grossCents", "principalCents", "accountId", "sourceType", "sourceId", "openingBalanceCents", "countedCents", "expectedCents", "differenceCents", "kind", "targetAccountId"];
  const after = Object.fromEntries(permitted.filter((key) => Object.hasOwn(row.body, key)).map((key) => [key, row.body[key]]));
  await client.query("INSERT INTO audit_events(id,tenant_id,actor_id,action,entity_type,entity_id,entity_version,at,field_names,before_values,after_values) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [randomUUID(), access.tenantId, access.actorId, action, row.entity_type, row.id, row.version, now, Object.keys(after), JSON.stringify(before), JSON.stringify(after)]);
}
export function agreementTerms(raw: unknown): AgreementTerms & { allowOverLimit?: boolean } {
  const input = inputRecord(raw); allowedKeys(input, ["downPaymentCents", "downPaymentDue", "installmentCount", "firstDue", "installmentDueDates", "allowOverLimit"]);
  if (input.allowOverLimit !== undefined && typeof input.allowOverLimit !== "boolean") throw invalidInput();
  return input as AgreementTerms & { allowOverLimit?: boolean };
}
const openBalanceQuery = `SELECT COALESCE(sum(i.amount_cents-COALESCE(a.paid,0)),0)::text AS open,
  COALESCE(sum(CASE WHEN i.due<$2::date THEN i.amount_cents-COALESCE(a.paid,0) ELSE 0 END),0)::text AS overdue,
  min(i.due) FILTER (WHERE i.due<$2::date AND i.amount_cents>COALESCE(a.paid,0))::text AS oldest
  FROM finance_installments i JOIN finance_agreements g ON g.id=i.agreement_id
  LEFT JOIN (SELECT installment_id,sum(amount_cents) paid FROM finance_effective_allocations GROUP BY installment_id) a ON a.installment_id=i.id WHERE g.customer_id=$1`;
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
async function currentLimit(client: PoolClient, customerId: string): Promise<number | null> {
  const row = (await client.query("SELECT limit_cents::text FROM finance_credit_limits WHERE customer_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1", [customerId])).rows[0];
  return row?.limit_cents == null ? null : cents(row.limit_cents);
}
/** Situação de crédito do cliente: em aberto, limite e atraso em dias (sem multa nem juros, decisão de 13/12/2026). */
export async function creditStatus(client: PoolClient, customerId: string, asOf: string) {
  const row = (await client.query(openBalanceQuery, [customerId, asOf])).rows[0], limitCents = await currentLimit(client, customerId), openCents = cents(row.open);
  return { customerId, limitCents, openCents, availableCents: limitCents === null ? null : Math.max(0, limitCents - openCents), overdueCents: cents(row.overdue), daysOverdue: row.oldest ? daysBetween(row.oldest, asOf) : 0 };
}
export async function createAgreement(client: PoolClient, access: FinanceAccess, now: Date, source: { id: string; type: "sale" | "order"; number: number; customerId: string; customerName: string; amountCents: number }, rawTerms: unknown): Promise<FinanceRecord> {
  financeNeed(access, "finance.agreements.create");
  const { allowOverLimit, ...terms } = agreementTerms(rawTerms);
  let rows;
  try { rows = planInstallments(source.amountCents, terms, financialDay(now)); } catch { throw invalidInput("Confira a entrada, parcelas e vencimentos."); }
  // Limite de crédito: conta o que fica a prazo (parcelas), não a entrada. Liberar acima exige quem gerencia contas.
  if (allowOverLimit) financeNeed(access, "finance.accounts.manage");
  const financed = rows.filter((row) => row.kind === "installment").reduce((sum, row) => sum + row.amountCents, 0);
  if (financed > 0 && !allowOverLimit) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`credit:${source.customerId}`]);
    const status = await creditStatus(client, source.customerId, financialDay(now));
    if (status.limitCents !== null && status.openCents + financed > status.limitCents) {
      const brl = (value: number) => (value / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
      throw new ApiError(409, "CREDIT_LIMIT", `O cliente passaria do limite de crédito: em aberto ${brl(status.openCents)}, a prazo nesta venda ${brl(financed)}, limite ${brl(status.limitCents)}.`);
    }
  }
  if ((await client.query("SELECT 1 FROM finance_agreements WHERE source_type=$1 AND source_id=$2", [source.type, source.id])).rowCount) throw conflict();
  const id = randomUUID(), label = `${source.type === "sale" ? "Venda" : "OS"} ${source.number}`;
  await client.query("INSERT INTO finance_agreements(id,source_type,source_id,source_label,customer_id,customer_name,principal_cents,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [id, source.type, source.id, label, source.customerId, source.customerName, source.amountCents, now, access.actorId]);
  const batch = rows.map((row) => ({ id: randomUUID(), agreement_id: id, kind: row.kind, number: row.number, count: row.count, amount_cents: row.amountCents, due: row.due, created_at: now.toISOString() }));
  await client.query("INSERT INTO finance_installments SELECT id,agreement_id,kind,number,count,amount_cents,due,created_at FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,agreement_id uuid,kind text,number integer,count integer,amount_cents bigint,due date,created_at timestamptz)", [JSON.stringify(batch)]);
  const result = await financeEntity(client, "agreement", id); await audit(client, access, result, "agreement.create", now); return result;
}
function cardFeeDto(row: Json) {
  return { machine: row.machine, type: row.card_type, minInstallments: row.min_installments, maxInstallments: row.max_installments, active: row.active, feeBps: row.fee_bps, firstDueDays: row.first_due_days };
}
const paymentQuery = `SELECT p.*,v.reason AS reversal_reason,v.at AS reversal_at,v.actor_id AS reversal_by,v.shift_id AS reversal_shift FROM finance_payments p LEFT JOIN finance_reversals v ON v.payment_id=p.id`;
const cardQuery = `SELECT r.id,r.card_sale_id,r.number,r.count,r.gross_cents::text,r.net_cents::text,r.due::text,
  s.payment_id,s.account_id,s.card_type,s.created_at,s.created_by,p.customer_id,p.receipt,p.reference,a.name AS account_name,t.settled_at,t.settled_by,v.at AS reversed_at
  FROM finance_card_receivables r JOIN finance_card_sales s ON s.id=r.card_sale_id JOIN finance_payments p ON p.id=s.payment_id
  JOIN finance_accounts a ON a.id=s.account_id LEFT JOIN finance_card_settlements t ON t.receivable_id=r.id LEFT JOIN finance_reversals v ON v.payment_id=s.payment_id`;
function cardDto(row: Json) {
  const grossCents = cents(row.gross_cents), netCents = cents(row.net_cents);
  const labels = [...new Set((row.receipt.allocations ?? []).map((line: Json) => line.sourceLabel))];
  return { paymentId: row.payment_id, cardSaleId: row.card_sale_id, accountId: row.account_id, accountName: row.account_name, customerId: row.customer_id, customerName: row.receipt.customerName,
    sourceLabel: labels.join(", "), cardType: row.card_type, reference: row.reference, number: row.number, count: row.count, grossCents, netCents, feeCents: grossCents - netCents, due: row.due,
    status: row.settled_at ? "settled" : row.reversed_at ? "reversed" : "open", settledAt: row.settled_at ? row.settled_at.toISOString() : null, settledBy: row.settled_by ?? null };
}
const installmentQuery = `SELECT i.id,i.agreement_id,i.kind,i.number,i.count,i.amount_cents::text,i.due::text,i.created_at,
  g.customer_id,g.customer_name,g.source_type,g.source_id,g.source_label,
  COALESCE(p.paid,0)::text AS paid_cents
  FROM finance_installments i JOIN finance_agreements g ON g.id=i.agreement_id
  LEFT JOIN (SELECT installment_id,sum(amount_cents) AS paid FROM finance_effective_allocations GROUP BY installment_id) p ON p.installment_id=i.id`;
function installmentDto(row: Json) {
  const amountCents = cents(row.amount_cents), paidCents = cents(row.paid_cents);
  return { id: row.id, agreementId: row.agreement_id, customerId: row.customer_id, customerName: row.customer_name, sourceType: row.source_type, sourceId: row.source_id, sourceLabel: row.source_label, kind: row.kind, number: row.number, count: row.count, amountCents, paidCents, balanceCents: integer(amountCents - paidCents), due: row.due, createdAt: row.created_at.toISOString() };
}
function paymentSource(data: Json): { type: "order" | "sale"; id: string } | null {
  if (data.sourceType === undefined && data.sourceId === undefined) return null;
  if (data.sourceType !== "order" && data.sourceType !== "sale") throw invalidInput();
  return { type: data.sourceType, id: requireUuid(data.sourceId) };
}
export async function receivePayment(client: PoolClient, access: FinanceAccess, now: Date, raw: unknown): Promise<FinanceRecord> {
  financeNeed(access, "finance.receive");
  const data = inputRecord(raw); allowedKeys(data, ["customerId", "amountCents", "method", "accountId", "shiftId", "reference", "creditConfirmed", "tenderedCents", "allocations", "sourceType", "sourceId", "card"]);
  const source = paymentSource(data);
  const customerId = requireUuid(data.customerId), amountCents = integer(data.amountCents, 1), accountId = requireUuid(data.accountId);
  const customer = (await client.query("SELECT id,name FROM customers WHERE id=$1", [customerId])).rows[0]; if (!customer) throw notFound();
  if (!["cash", "pix", "transfer", "card"].includes(data.method as string) || typeof data.creditConfirmed !== "boolean") throw invalidInput();
  if ((data.method === "card") !== (data.card !== undefined)) throw invalidInput("Informe os dados do cartão.");
  let card: CardPlan | null = null;
  if (data.method === "card") { try { card = planCardReceivables(data.card, amountCents, financialDay(now)); } catch { throw invalidInput("Confira os dados do cartão."); } }
  const account = (await client.query("SELECT * FROM finance_accounts WHERE id=$1 AND active=true", [accountId])).rows[0]; if (!account) throw conflict();
  let shiftId: string | null = null, reference = text(data.reference ?? "", 160, true), tenderedCents = amountCents;
  if (data.method === "cash") {
    if (account.type !== "cash" || data.shiftId === undefined) throw conflict();
    shiftId = requireUuid(data.shiftId);
    const shift = (await client.query("SELECT * FROM finance_shifts WHERE id=$1 AND account_id=$2 AND status='open'", [shiftId, accountId])).rows[0];
    if (!shift || shift.opened_by !== access.actorId || financialDay(shift.opened_at) !== financialDay(now) || +shift.opened_at > +now) throw conflict();
    const last = (await client.query("SELECT max(at) AS at FROM finance_movements WHERE shift_id=$1", [shiftId])).rows[0].at;
    if (last && +last > +now) throw conflict();
    tenderedCents = data.tenderedCents === undefined ? amountCents : integer(data.tenderedCents, amountCents);
    reference ||= "Recebimento em dinheiro";
  } else if (card) {
    if (data.creditConfirmed !== true || data.shiftId !== undefined || (data.tenderedCents !== undefined && data.tenderedCents !== amountCents)) throw invalidInput("Confirme a aprovação na maquininha.");
    if (account.type !== "bank") throw conflict();
    reference ||= `Cartão ${card.type === "debit" ? "débito" : `crédito ${card.installments}x`}`;
  } else {
    if (account.type !== "bank" || data.creditConfirmed !== true || !reference || data.shiftId !== undefined) throw invalidInput("Confira o crédito e a conta de destino.");
    if (data.tenderedCents !== undefined && data.tenderedCents !== amountCents) throw invalidInput();
  }
  const rows = (await client.query(`${installmentQuery} WHERE g.customer_id=$1 ORDER BY i.due,i.created_at,i.id`, [customerId])).rows.map(installmentDto).filter((row) => row.balanceCents > 0);
  const outstanding = integer(rows.reduce((sum, row) => sum + row.balanceCents, 0));
  const eligibleRows = source ? rows.filter((row) => row.sourceType === source.type && row.sourceId === source.id) : rows;
  if (amountCents > integer(eligibleRows.reduce((sum, row) => sum + row.balanceCents, 0))) throw conflict();
  let allocations: { installmentId: string; amountCents: number }[];
  if (data.allocations !== undefined) {
    if (!Array.isArray(data.allocations) || !data.allocations.length || data.allocations.length > 100) throw invalidInput();
    const seen = new Set<string>(); allocations = data.allocations.map((rawLine) => {
      const line = inputRecord(rawLine); allowedKeys(line, ["installmentId", "amountCents"]); const id = requireUuid(line.installmentId), amount = integer(line.amountCents, 1);
      if (seen.has(id)) throw invalidInput(); seen.add(id); return { installmentId: id, amountCents: amount };
    });
    if (integer(allocations.reduce((sum, row) => sum + row.amountCents, 0)) !== amountCents) throw invalidInput();
  } else {
    let remaining = amountCents; allocations = [];
    for (const row of eligibleRows) { if (!remaining) break; const amount = Math.min(remaining, row.balanceCents); allocations.push({ installmentId: row.id, amountCents: amount }); remaining -= amount; }
    if (remaining || allocations.length > 100) throw invalidInput("Receba até 100 parcelas por operação.");
  }
  const details = allocations.map((allocation) => {
    const row = eligibleRows.find((entry) => entry.id === allocation.installmentId);
    if (!row || allocation.amountCents > row.balanceCents) throw conflict();
    return { ...allocation, sourceType: row.sourceType, sourceId: row.sourceId, sourceLabel: row.sourceLabel, due: row.due, remainingCents: row.balanceCents - allocation.amountCents };
  });
  integer(await accountBalance(client, accountId) + amountCents);
  const id = randomUUID();
  const receipt = { code: `REC-${id.toUpperCase()}`, companyName: access.tenantName ?? access.tenantId, customerName: customer.name, amountCents, method: data.method, accountName: account.name,
    receivedAt: now.toISOString(), receivedOn: financialDay(now), receivedBy: access.actorId, receivedByName: access.actorName ?? access.actorId, reference,
    tenderedCents, changeCents: tenderedCents - amountCents, allocations: details, remainingCents: outstanding - amountCents,
    ...(card ? { card: { type: card.type, installments: card.installments, grossCents: card.grossCents, netCents: card.netCents, feeCents: card.feeCents, firstDue: card.rows[0].due, lastDue: card.rows.at(-1)!.due } } : {}) };
  await client.query("INSERT INTO finance_payments(id,customer_id,account_id,shift_id,amount_cents,method,reference,at,actor_id,receipt) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [id, customerId, accountId, shiftId, amountCents, data.method, reference, now, access.actorId, JSON.stringify(receipt)]);
  await client.query("INSERT INTO finance_allocations(payment_id,installment_id,amount_cents) SELECT $1,id,amount FROM jsonb_to_recordset($2::jsonb) AS x(id uuid,amount bigint)", [id, JSON.stringify(allocations.map((row) => ({ id: row.installmentId, amount: row.amountCents })))]);
  if (card) {
    // O cliente fica quitado; o dinheiro só entra na conta quando cada parcela da adquirente for baixada.
    const saleId = randomUUID();
    await client.query("INSERT INTO finance_card_sales(id,payment_id,account_id,card_type,installment_count,amount_cents,gross_cents,net_cents,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [saleId, id, accountId, card.type, card.installments, amountCents, card.grossCents, card.netCents, now, access.actorId]);
    await client.query("INSERT INTO finance_card_receivables SELECT id,card_sale_id,number,count,gross_cents,net_cents,due FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,card_sale_id uuid,number integer,count integer,gross_cents bigint,net_cents bigint,due date)",
      [JSON.stringify(card.rows.map((row) => ({ id: randomUUID(), card_sale_id: saleId, number: row.number, count: row.count, gross_cents: row.grossCents, net_cents: row.netCents, due: row.due })))]);
  } else await client.query("INSERT INTO finance_movements(id,account_id,payment_id,shift_id,amount_cents,at) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), accountId, id, shiftId, amountCents, now]);
  const result = await financeEntity(client, "payment", id); await audit(client, access, result, "payment.receive", now); return result;
}
export async function applyFinance(client: PoolClient, access: FinanceAccess, now: Date, type: string, data: Json): Promise<FinanceRecord> {
  if (type === "payment.receive") return receivePayment(client, access, now, data);
  if (type.startsWith("payable.")) return applyPayable(client, access, now, type, data);
  if (type === "creditLimit.set") {
    financeNeed(access, "finance.accounts.manage"); allowedKeys(data, ["customerId", "limitCents"]);
    const customerId = requireUuid(data.customerId); if (!Object.hasOwn(data, "limitCents")) throw invalidInput();
    const limit = data.limitCents === null ? null : integer(data.limitCents);
    if (!(await client.query("SELECT 1 FROM customers WHERE id=$1", [customerId])).rowCount) throw notFound();
    const id = randomUUID();
    await client.query("INSERT INTO finance_credit_limits(id,customer_id,limit_cents,created_at,created_by) VALUES($1,$2,$3,$4,$5)", [id, customerId, limit, now, access.actorId]);
    const result = await financeEntity(client, "creditLimit", id); await audit(client, access, result, type, now); return result;
  }
  if (type === "payment.reverse") {
    // Estorno é um evento novo: o pagamento e o recibo ficam no histórico; as alocações deixam de contar.
    financeNeed(access, "finance.reverse"); allowedKeys(data, ["paymentId", "reason"]);
    const id = requireUuid(data.paymentId), reason = text(data.reason, 300); if (reason.length < 3) throw invalidInput("Informe o motivo do estorno.");
    const payment = (await client.query(`${paymentQuery} WHERE p.id=$1`, [id])).rows[0]; if (!payment) throw notFound(); if (payment.reversal_at) throw conflict();
    let shiftId: string | null = null;
    if (payment.method === "card") {
      if ((await client.query("SELECT 1 FROM finance_card_sales s JOIN finance_card_receivables r ON r.card_sale_id=s.id JOIN finance_card_settlements t ON t.receivable_id=r.id WHERE s.payment_id=$1 LIMIT 1", [id])).rowCount) throw conflict();
    } else if (payment.method === "cash") {
      const shift = (await client.query("SELECT * FROM finance_shifts WHERE account_id=$1 AND status='open'", [payment.account_id])).rows[0];
      if (!shift || shift.opened_by !== access.actorId || financialDay(shift.opened_at) !== financialDay(now) || +shift.opened_at > +now) throw conflict();
      shiftId = shift.id;
    }
    await client.query("INSERT INTO finance_reversals(payment_id,reason,shift_id,at,actor_id) VALUES($1,$2,$3,$4,$5)", [id, reason, shiftId, now, access.actorId]);
    if (payment.method !== "card") await client.query("INSERT INTO finance_movements(id,account_id,reversal_of,shift_id,amount_cents,at) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), payment.account_id, id, shiftId, -cents(payment.amount_cents), now]);
    const result = await financeEntity(client, "payment", id); await audit(client, access, result, type, now, { status: "received" }); return result;
  }
  if (type === "card.settle") {
    // Uma parcela ou um lote (ex.: tudo o que caiu no dia); qualquer falha cancela o lote inteiro.
    financeNeed(access, "finance.receive"); allowedKeys(data, ["receivableId", "receivableIds"]);
    if ((data.receivableId === undefined) === (data.receivableIds === undefined)) throw invalidInput();
    const raw = data.receivableIds === undefined ? [data.receivableId] : data.receivableIds;
    if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw invalidInput("Baixe de 1 a 100 parcelas por vez.");
    const ids = raw.map((value) => requireUuid(value)); if (new Set(ids).size !== ids.length) throw invalidInput();
    const rows = (await client.query(`${cardQuery} WHERE r.id=ANY($1::uuid[])`, [ids])).rows; if (rows.length !== ids.length) throw notFound();
    let first: FinanceRecord | undefined;
    for (const id of ids) {
      const row = rows.find((entry) => entry.id === id)!; if (row.settled_at || row.reversed_at) throw conflict();
      const account = (await client.query("SELECT active FROM finance_accounts WHERE id=$1", [row.account_id])).rows[0]; if (!account?.active) throw conflict();
      const amount = cents(row.net_cents); integer(await accountBalance(client, row.account_id) + amount);
      const movementId = randomUUID();
      await client.query("INSERT INTO finance_movements(id,account_id,card_receivable_id,amount_cents,at) VALUES($1,$2,$3,$4,$5)", [movementId, row.account_id, id, amount, now]);
      await client.query("INSERT INTO finance_card_settlements(receivable_id,movement_id,settled_at,settled_by) VALUES($1,$2,$3,$4)", [id, movementId, now, access.actorId]);
      const result = await financeEntity(client, "card", id); await audit(client, access, result, type, now, { status: "open" }); first ??= result;
    }
    return first!;
  }
  if (type === "cash.adjust" || type === "account.transfer") {
    // Sangria, suprimento e transferência: dinheiro que muda de lugar sem ser receita.
    const transfer = type === "account.transfer";
    allowedKeys(data, transfer ? ["fromAccountId", "toAccountId", "amountCents", "reason"] : ["accountId", "kind", "amountCents", "reason"]);
    if (!transfer && data.kind !== "withdrawal" && data.kind !== "deposit") throw invalidInput();
    const amount = integer(data.amountCents, 1), reason = text(data.reason, 300); if (reason.length < 3) throw invalidInput("Informe o motivo.");
    const fromId = requireUuid(transfer ? data.fromAccountId : data.accountId), toId = transfer ? requireUuid(data.toAccountId) : null;
    if (toId === fromId) throw invalidInput("Escolha contas diferentes.");
    const accounts = (await client.query("SELECT * FROM finance_accounts WHERE id=ANY($1::uuid[]) AND active=true", [[fromId, ...(toId ? [toId] : [])]])).rows;
    const from = accounts.find((row) => row.id === fromId), to = toId ? accounts.find((row) => row.id === toId) : null;
    if (!from || (toId && !to) || (!transfer && from.type !== "cash")) throw conflict();
    const ownShift = async (account: Json) => {
      if (account.type !== "cash") return null;
      const shift = (await client.query("SELECT * FROM finance_shifts WHERE account_id=$1 AND status='open'", [account.id])).rows[0];
      if (!shift || shift.opened_by !== access.actorId || financialDay(shift.opened_at) !== financialDay(now) || +shift.opened_at > +now) throw conflict();
      return shift.id as string;
    };
    const shiftId = await ownShift(from), targetShiftId = to ? await ownShift(to) : null;
    const outgoing = transfer || data.kind === "withdrawal";
    if (outgoing && await accountBalance(client, fromId) < amount) throw conflict();
    if (!outgoing) integer(await accountBalance(client, fromId) + amount); if (to) integer(await accountBalance(client, to.id) + amount);
    const id = randomUUID(), kind = transfer ? "transfer" : data.kind;
    await client.query("INSERT INTO finance_adjustments(id,kind,account_id,target_account_id,amount_cents,reason,shift_id,target_shift_id,at,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [id, kind, fromId, toId, amount, reason, shiftId, targetShiftId, now, access.actorId]);
    await client.query("INSERT INTO finance_movements(id,account_id,adjustment_id,shift_id,amount_cents,at) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), fromId, id, shiftId, outgoing ? -amount : amount, now]);
    if (to) await client.query("INSERT INTO finance_movements(id,account_id,adjustment_id,shift_id,amount_cents,at) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), to.id, id, targetShiftId, amount, now]);
    const result = await financeEntity(client, "adjustment", id); await audit(client, access, result, type, now); return result;
  }
  if (type === "cardFee.set") {
    // Cada alteração é uma linha nova; a mais recente da mesma maquininha, modalidade e faixa vale.
    allowedKeys(data, ["machine", "type", "minInstallments", "maxInstallments", "feeBps", "firstDueDays", "active"]);
    const machine = text(data.machine, 80), active = data.active === undefined ? true : data.active;
    if (data.type !== "credit" && data.type !== "debit") throw invalidInput(); if (typeof active !== "boolean") throw invalidInput();
    const min = integer(data.minInstallments, 1, 24), max = integer(data.maxInstallments, min, data.type === "debit" ? 1 : 24);
    const fee = active ? integer(data.feeBps, 0, 10000) : null, days = active ? integer(data.firstDueDays, 0, 120) : null;
    if (!active && (data.feeBps !== undefined || data.firstDueDays !== undefined)) throw invalidInput();
    const id = randomUUID();
    await client.query("INSERT INTO finance_card_fees(id,machine,card_type,min_installments,max_installments,active,fee_bps,first_due_days,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [id, machine, data.type, min, max, active, fee, days, now, access.actorId]);
    const result = await financeEntity(client, "cardFee", id); await audit(client, access, result, type, now); return result;
  }
  if (type === "account.create") {
    allowedKeys(data, ["name", "type"]); const name = text(data.name, 120); if (!["cash", "bank"].includes(data.type)) throw invalidInput();
    const id = randomUUID(); await client.query("INSERT INTO finance_accounts(id,name,type,created_at,created_by) VALUES($1,$2,$3,$4,$5)", [id, name, data.type, now, access.actorId]);
    const result = await financeEntity(client, "account", id); await audit(client, access, result, type, now); return result;
  }
  if (type === "shift.open") {
    allowedKeys(data, ["accountId"]); const accountId = requireUuid(data.accountId);
    const account = (await client.query("SELECT * FROM finance_accounts WHERE id=$1 AND active=true", [accountId])).rows[0];
    if (!account || account.type !== "cash" || (await client.query("SELECT 1 FROM finance_shifts WHERE account_id=$1 AND status='open'", [accountId])).rowCount) throw conflict();
    const id = randomUUID(); await client.query("INSERT INTO finance_shifts(id,account_id,status,opening_balance_cents,opened_at,opened_by) VALUES($1,$2,'open',$3,$4,$5)", [id, accountId, await accountBalance(client, accountId), now, access.actorId]);
    const result = await financeEntity(client, "shift", id); await audit(client, access, result, type, now); return result;
  }
  if (type === "shift.close") {
    allowedKeys(data, ["id", "version", "countedCents"]); const id = requireUuid(data.id), version = integer(data.version, 1), counted = integer(data.countedCents);
    const row = (await client.query("SELECT * FROM finance_shifts WHERE id=$1", [id])).rows[0]; if (!row) throw notFound();
    if (row.opened_by !== access.actorId) throw forbidden(); if (row.status !== "open" || row.version !== version || +row.opened_at > +now) throw conflict();
    const last = (await client.query("SELECT max(at) AS at FROM finance_movements WHERE shift_id=$1", [row.id])).rows[0].at;
    if (last && +last > +now) throw conflict();
    const expected = await accountBalance(client, row.account_id);
    await client.query("UPDATE finance_shifts SET status='closed',closed_at=$2,closed_by=$3,counted_cents=$4,expected_cents=$5,difference_cents=$6,version=version+1 WHERE id=$1", [id, now, access.actorId, counted, expected, counted - expected]);
    const result = await financeEntity(client, "shift", id); await audit(client, access, result, type, now, { status: "open" }); return result;
  }
  throw invalidInput();
}
function pagination(query: Json) {
  const number = (value: unknown, fallback: number, min: number, max: number) => value === undefined ? fallback : typeof value === "string" && /^\d+$/.test(value) ? integer(Number(value), min, max) : (() => { throw invalidInput(); })();
  return { limit: number(query.limit, 25, 1, 100), offset: number(query.offset, 0, 0, 10000) };
}
export async function readFinance(access: FinanceAccess, resource: string, raw: unknown) {
  financeNeed(access, "finance.read"); const query = inputRecord(raw);
  const payables = ["payables", "cashflow", "dre"].includes(resource);
  allowedKeys(query, payables ? ["q", "status", "limit", "offset", "from", "to", "month"] : ["customerId", "accountId", "q", "status", "limit", "offset", "sourceType", "sourceId", "saleId"]); const page = pagination(query);
  if (payables) {
    let client: PoolClient | undefined;
    try {
      client = await access.pool.connect(); await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const now = (await client.query("SELECT clock_timestamp() AS at")).rows[0].at as Date;
      const result = await readPayables(client, resource, query, financialDay(now), page); await client.query("COMMIT"); return result;
    } catch (error) {
      if (client) { try { await client.query("ROLLBACK"); } catch { /* preserve error */ } }
      if (error instanceof ApiError) throw error; throw unavailable();
    } finally { client?.release(); }
  }
  if (query.saleId !== undefined && resource !== "card-receivables") throw invalidInput();
  const saleId = query.saleId === undefined ? null : requireUuid(query.saleId);
  const source = paymentSource(query); if (source && resource !== "installments") throw invalidInput();
  const customerId = query.customerId === undefined ? null : requireUuid(query.customerId), accountId = query.accountId === undefined ? null : requireUuid(query.accountId);
  const q = query.q === undefined ? "" : text(query.q, 100, true), status = query.status ?? "all";
  const statuses = resource === "agreements" ? ["all", "active", "overdue", "settled"] : resource === "card-receivables" ? ["all", "open", "settled", "reversed"] : ["all", "open", "overdue"];
  if (typeof status !== "string" || !statuses.includes(status)) throw invalidInput();
  let client: PoolClient | undefined;
  try {
    client = await access.pool.connect(); await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const now = (await client.query("SELECT clock_timestamp() AS at")).rows[0].at as Date, asOf = financialDay(now);
    let result: Json;
    if (resource === "credit") {
      if (!customerId) throw invalidInput();
      if (!(await client.query("SELECT 1 FROM customers WHERE id=$1", [customerId])).rowCount) throw notFound();
      result = await creditStatus(client, customerId, asOf);
    } else if (resource === "overview") {
      const aggregate = `WITH sums AS (SELECT g.customer_id,sum(i.amount_cents-COALESCE(a.paid,0)) AS outstanding,sum(CASE WHEN i.due<$1::date THEN i.amount_cents-COALESCE(a.paid,0) ELSE 0 END) AS overdue,sum(COALESCE(a.paid,0)) AS paid
        FROM finance_installments i JOIN finance_agreements g ON g.id=i.agreement_id LEFT JOIN (SELECT installment_id,sum(amount_cents) paid FROM finance_effective_allocations GROUP BY installment_id) a ON a.installment_id=i.id GROUP BY g.customer_id)
        SELECT c.id,c.name,s.outstanding::text,s.overdue::text,s.paid::text FROM sums s JOIN customers c ON c.id=s.customer_id WHERE strpos(lower(c.name),lower($2))>0 AND ($3::uuid IS NULL OR c.id=$3) ${status === "open" ? "AND s.outstanding>0" : status === "overdue" ? "AND s.overdue>0" : ""}`;
      const values = [asOf, q, customerId];
      const count = (await client.query(`SELECT count(*)::int AS total FROM (${aggregate}) x`, values)).rows[0].total;
      const rows = (await client.query(`${aggregate} ORDER BY lower(c.name),c.id LIMIT $4 OFFSET $5`, [...values, page.limit, page.offset])).rows;
      const accounts = (await client.query("SELECT a.*,COALESCE(m.balance,0)::text AS balance_cents FROM finance_accounts a LEFT JOIN (SELECT account_id,sum(amount_cents) AS balance FROM finance_movements GROUP BY account_id) m ON m.account_id=a.id ORDER BY lower(a.name),a.id")).rows;
      const shifts = (await client.query("SELECT * FROM finance_shifts WHERE status='open' ORDER BY opened_at,id")).rows;
      const accountDtos = accounts.map((row) => dto(projectFinance("account", row, cents(row.balance_cents))));
      const shiftDtos = shifts.map((row) => dto(projectFinance("shift", row)));
      result = { items: rows.map((row) => ({ id: row.id, customerId: row.id, customerName: row.name, outstandingCents: cents(row.outstanding), overdueCents: cents(row.overdue), paidCents: cents(row.paid) })), total: count, ...page, accounts: accountDtos, shifts: shiftDtos, asOf };
    } else if (resource === "installments") {
      let clauses = "($1::uuid IS NULL OR g.customer_id=$1)" + (status === "open" ? " AND i.amount_cents>COALESCE(p.paid,0)" : status === "overdue" ? " AND i.amount_cents>COALESCE(p.paid,0) AND i.due<$2::date" : "");
      const values: unknown[] = status === "overdue" ? [customerId, asOf] : [customerId];
      if (source) { values.push(source.type, source.id); clauses += ` AND g.source_type=$${values.length - 1} AND g.source_id=$${values.length}::uuid`; }
      const count = (await client.query(`SELECT count(*)::int AS total FROM (${installmentQuery} WHERE ${clauses}) x`, values)).rows[0].total;
      const rows = (await client.query(`${installmentQuery} WHERE ${clauses} ORDER BY i.due,i.created_at,i.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, page.limit, page.offset])).rows;
      result = { items: rows.map((row) => { const item = installmentDto(row); return { ...item, daysOverdue: item.balanceCents > 0 && item.due < asOf ? daysBetween(item.due, asOf) : 0 }; }), total: count, ...page, asOf };
    } else if (resource === "agreements") {
      // Crediário: cada venda/OS combinada fica ativa até o saldo chegar a zero.
      const base = `SELECT g.id,g.source_type,g.source_id,g.source_label,g.customer_id,g.customer_name,g.principal_cents::text,g.created_at,
          count(i.id) FILTER (WHERE i.kind='installment')::int AS installment_count,COALESCE(sum(p.paid),0)::text AS paid,
          COALESCE(sum(CASE WHEN i.due<$1::date THEN i.amount_cents-COALESCE(p.paid,0) ELSE 0 END),0)::text AS overdue,
          min(i.due) FILTER (WHERE i.amount_cents>COALESCE(p.paid,0))::text AS next_due,
          min(i.due) FILTER (WHERE i.amount_cents>COALESCE(p.paid,0) AND i.due<$1::date)::text AS oldest_overdue,
          (SELECT c.phone FROM customers c WHERE c.id=g.customer_id) AS customer_phone
        FROM finance_agreements g JOIN finance_installments i ON i.agreement_id=g.id
        LEFT JOIN (SELECT installment_id,sum(amount_cents) AS paid FROM finance_effective_allocations GROUP BY installment_id) p ON p.installment_id=i.id
        WHERE strpos(lower(g.customer_name),lower($2))>0 AND ($3::uuid IS NULL OR g.customer_id=$3) GROUP BY g.id`;
      const filter = status === "active" ? "WHERE x.principal_cents::bigint>x.paid::bigint" : status === "overdue" ? "WHERE x.overdue::bigint>0" : status === "settled" ? "WHERE x.principal_cents::bigint=x.paid::bigint" : "";
      const values = [asOf, q, customerId];
      const count = (await client.query(`SELECT count(*)::int AS total FROM (${base}) x ${filter}`, values)).rows[0].total;
      const rows = (await client.query(`SELECT * FROM (${base}) x ${filter} ORDER BY x.next_due NULLS LAST,x.created_at DESC,x.id LIMIT $4 OFFSET $5`, [...values, page.limit, page.offset])).rows;
      result = { items: rows.map((row) => {
        const principalCents = cents(row.principal_cents), paidCents = cents(row.paid), overdueCents = cents(row.overdue), balanceCents = integer(principalCents - paidCents);
        return { agreementId: row.id, sourceType: row.source_type, sourceId: row.source_id, sourceLabel: row.source_label, customerId: row.customer_id, customerName: row.customer_name,
          principalCents, paidCents, balanceCents, overdueCents, nextDue: row.next_due ?? null, installmentCount: row.installment_count,
          daysOverdue: row.oldest_overdue ? daysBetween(row.oldest_overdue, asOf) : 0, customerPhone: row.customer_phone ?? "",
          status: balanceCents === 0 ? "settled" : overdueCents > 0 ? "overdue" : "active", createdAt: row.created_at.toISOString() };
      }), total: count, ...page, asOf };
    } else if (resource === "card-fees") {
      const rows = (await client.query(`SELECT * FROM (SELECT DISTINCT ON (lower(machine),card_type,min_installments,max_installments) * FROM finance_card_fees
        ORDER BY lower(machine),card_type,min_installments,max_installments,created_at DESC,id DESC) x WHERE active ORDER BY lower(machine),card_type,min_installments LIMIT 500`)).rows;
      result = { items: rows.map((row) => ({ id: row.id, ...cardFeeDto(row), createdAt: row.created_at.toISOString() })), total: rows.length, limit: 500, offset: 0 };
    } else if (resource === "card-receivables") {
      const values: unknown[] = [customerId, accountId, saleId];
      const clauses = `($1::uuid IS NULL OR p.customer_id=$1) AND ($2::uuid IS NULL OR s.account_id=$2) AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM finance_effective_allocations l JOIN finance_installments i ON i.id=l.installment_id JOIN finance_agreements g ON g.id=i.agreement_id WHERE l.payment_id=p.id AND g.source_id=$3))`
        + (status === "open" ? " AND t.settled_at IS NULL AND v.payment_id IS NULL" : status === "settled" ? " AND t.settled_at IS NOT NULL" : status === "reversed" ? " AND v.payment_id IS NOT NULL" : "");
      const count = (await client.query(`SELECT count(*)::int AS total FROM (${cardQuery} WHERE ${clauses}) x`, values)).rows[0].total;
      const rows = (await client.query(`${cardQuery} WHERE ${clauses} ORDER BY r.due,s.created_at,r.card_sale_id,r.number LIMIT $4 OFFSET $5`, [...values, page.limit, page.offset])).rows;
      const months = (await client.query(`SELECT left(r.due,7) AS month,count(*)::int AS count,sum(r.gross_cents::bigint)::text AS gross,sum(r.net_cents::bigint)::text AS net FROM (${cardQuery} WHERE ${clauses}) r GROUP BY 1 ORDER BY 1 LIMIT 60`, values)).rows;
      result = { items: rows.map((row) => ({ id: row.id, ...cardDto(row) })), total: count, ...page, asOf,
        months: months.map((row) => ({ month: row.month, count: row.count, grossCents: cents(row.gross), feeCents: cents(row.gross) - cents(row.net), netCents: cents(row.net) })) };
    } else if (resource === "payments" || resource === "movements") {
      const payments = resource === "payments", table = payments ? "finance_payments" : "finance_movements", column = payments ? "customer_id" : "account_id", value = payments ? customerId : accountId;
      const count = (await client.query(`SELECT count(*)::int AS total FROM ${table} WHERE ($1::uuid IS NULL OR ${column}=$1)`, [value])).rows[0].total;
      const rows = (await client.query(payments ? `${paymentQuery} WHERE ($1::uuid IS NULL OR p.customer_id=$1) ORDER BY p.at DESC,p.id DESC LIMIT $2 OFFSET $3` : `SELECT * FROM ${table} WHERE ($1::uuid IS NULL OR ${column}=$1) ORDER BY at DESC,id DESC LIMIT $2 OFFSET $3`, [value, page.limit, page.offset])).rows;
      const items = rows.map((row) => payments ? dto(projectFinance("payment", row)) : { id: row.id, accountId: row.account_id, paymentId: row.payment_id, cardReceivableId: row.card_receivable_id ?? null, reversalOf: row.reversal_of ?? null, adjustmentId: row.adjustment_id ?? null, payablePaymentId: row.payable_payment_id ?? null, shiftId: row.shift_id, amountCents: integer(Number(row.amount_cents), -Number.MAX_SAFE_INTEGER), at: row.at.toISOString() });
      result = { items, total: count, ...page };
    } else if (resource.startsWith("payments/")) result = { payment: dto(await financeEntity(client, "payment", resource.slice(9))) };
    else throw notFound();
    await client.query("COMMIT"); return result;
  } catch (error) {
    if (client) { try { await client.query("ROLLBACK"); } catch { /* preserve error */ } }
    if (error instanceof ApiError) throw error; throw unavailable();
  } finally { client?.release(); }
}
