import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createFixture, login, authHeaders, createCustomer, TENANT_A, assertError, type Fixture, type TestApp } from "./helpers.ts";

// PAY01–PAY06 (contas a pagar), FLOW01 (fluxo de caixa) e DRE01 (resultado do mês), Fase 2 do planejamento
// de 12/12/2026, definidos antes do código. Fixtures genéricas e isoladas.
let fixture: Fixture;
before(async () => { fixture = await createFixture(); });
after(async () => { await fixture?.close(); });
const opBase = `/api/v1/tenants/${TENANT_A}/operations`;
const finBase = `/api/v1/tenants/${TENANT_A}/finance`;
async function scenario(run: (app: TestApp, cookie: string) => Promise<void>) {
  const app = await fixture.app();
  try { const actor = await fixture.user(); const { cookie } = await login(app, actor); await run(app, cookie); }
  finally { await app.close(); }
}
async function request(app: TestApp, cookie: string, type: string, data: unknown, requestId: string = randomUUID()) {
  return app.instance.inject({ method: "POST", url: `${opBase}/commands`, headers: authHeaders(cookie), payload: { requestId, type, data } });
}
async function command(app: TestApp, cookie: string, type: string, data: unknown, requestId?: string): Promise<any> {
  const response = await request(app, cookie, type, data, requestId);
  assert.equal(response.statusCode, 200, response.body); return response.json().entity;
}
async function get(app: TestApp, cookie: string, resource: string): Promise<any> {
  const response = await app.instance.inject({ method: "GET", url: `${finBase}/${resource}`, headers: { cookie } });
  assert.equal(response.statusCode, 200, response.body); assert.equal(response.json().tenantId, TENANT_A); return response.json();
}
async function account(app: TestApp, cookie: string, type = "bank") {
  return command(app, cookie, "account.create", { name: `Conta fictícia ${randomUUID()}`, type });
}
async function balance(app: TestApp, cookie: string, accountId: string) {
  return (await get(app, cookie, "overview")).accounts.find((row: any) => row.id === accountId).balanceCents;
}
async function fixtureSale(app: TestApp, cookie: string, price: number) {
  const buyer = await createCustomer(app, cookie);
  const product = await command(app, cookie, "product.create", { sku: `CARD-${randomUUID()}`, name: `Produto ${randomUUID()}`, salePriceCents: price });
  await command(app, cookie, "stock.receive", { productId: product.id, quantity: 3, reference: "Entrada fictícia" });
  return { buyer, items: [{ productId: product.id, quantity: 1, version: product.version }] };
}
function card(accountId: string, amountCents: number, card: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return { amountCents, method: "card", accountId, creditConfirmed: true, reference: "NSU 123456", card, ...patch };
}
async function cardSale(app: TestApp, cookie: string, price: number, cardData: Record<string, unknown>) {
  const bank = await account(app, cookie), { buyer, items } = await fixtureSale(app, cookie, price);
  const sale = await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: price, installmentCount: 0 }, payment: card(bank.id, price, cardData) });
  return { bank, buyer, sale };
}

async function funded(app: TestApp, cookie: string, amountCents: number) {
  const bank = await account(app, cookie), { buyer, items } = await fixtureSale(app, cookie, amountCents);
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: amountCents, installmentCount: 0 }, payment: { amountCents, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix fictício" } });
  return bank;
}
const payee = () => `Fornecedor ${randomUUID().slice(0, 8)}`;
async function payable(app: TestApp, cookie: string, patch: Record<string, unknown> = {}) {
  return command(app, cookie, "payable.create", { payee: payee(), category: "rent", description: "Aluguel da loja", installments: [{ amountCents: 150000, due: "2027-01-05" }, { amountCents: 150000, due: "2027-02-05" }, { amountCents: 150000, due: "2027-03-05" }], ...patch });
}

test("PAY01 conta a pagar em 3 meses aparece com vencimentos, saldo e situação", async () => scenario(async (app, cookie) => {
  const created = await payable(app, cookie);
  assert.equal(created.payee.startsWith("Fornecedor"), true); assert.equal(created.category, "rent"); assert.equal(created.totalCents, 450000);
  const list = await get(app, cookie, `payables?q=${encodeURIComponent(created.payee)}&status=all`);
  assert.equal(list.total, 3);
  assert.deepEqual(list.items.map((row: any) => [row.number, row.count, row.due, row.amountCents, row.paidCents, row.balanceCents, row.status]),
    [[1, 3, "2027-01-05", 150000, 0, 150000, "open"], [2, 3, "2027-02-05", 150000, 0, 150000, "open"], [3, 3, "2027-03-05", 150000, 0, 150000, "open"]]);
  assert.equal(list.items[0].payableId, created.id); assert.equal(list.items[0].description, "Aluguel da loja");
}));

test("PAY02 pagamento parcial e total saem da conta e mudam a situação da parcela", async () => scenario(async (app, cookie) => {
  const bank = await funded(app, cookie, 200000), created = await payable(app, cookie);
  const [first] = (await get(app, cookie, `payables?q=${encodeURIComponent(created.payee)}&status=open`)).items;
  const attempt = randomUUID(), paid = await command(app, cookie, "payable.pay", { installmentId: first.id, amountCents: 50000, accountId: bank.id, reference: "Boleto 1" }, attempt);
  assert.equal(paid.amountCents, 50000); assert.equal(paid.installmentId, first.id);
  await command(app, cookie, "payable.pay", { installmentId: first.id, amountCents: 50000, accountId: bank.id, reference: "Boleto 1" }, attempt);
  assert.equal(await balance(app, cookie, bank.id), 150000, "replay não duplica");
  await command(app, cookie, "payable.pay", { installmentId: first.id, amountCents: 100000, accountId: bank.id, reference: "Boleto 1 resto" });
  assert.equal(await balance(app, cookie, bank.id), 50000);
  const rows = (await get(app, cookie, `payables?q=${encodeURIComponent(created.payee)}&status=all`)).items;
  assert.deepEqual(rows.map((row: any) => [row.paidCents, row.status]), [[150000, "paid"], [0, "open"], [0, "open"]]);
  assertError(await request(app, cookie, "payable.pay", { installmentId: first.id, amountCents: 1, accountId: bank.id, reference: "Excesso" }), 409);
  assertError(await request(app, cookie, "payable.pay", { installmentId: rows[1].id, amountCents: 60000, accountId: bank.id, reference: "Sem saldo" }), 409);
  assert.equal((await get(app, cookie, `payables?q=${encodeURIComponent(created.payee)}&status=paid`)).total, 1);
  const movements = (await get(app, cookie, `movements?accountId=${bank.id}`)).items;
  assert.equal(movements.filter((row: any) => row.payablePaymentId).length, 2);
}));

test("PAY03 conta vencida aparece em atraso", async () => scenario(async (app, cookie) => {
  const created = await payable(app, cookie, { installments: [{ amountCents: 9900, due: "2020-02-10" }] });
  const overdue = await get(app, cookie, `payables?q=${encodeURIComponent(created.payee)}&status=overdue`);
  assert.equal(overdue.total, 1); assert.equal(overdue.items[0].status, "overdue");
}));

test("PAY04 conta da compra por XML fica ligada à compra e não duplica", async () => scenario(async (app, cookie) => {
  const supplier = randomUUID();
  const purchase = await command(app, cookie, "purchase.confirm", { document: { key: `NFE-${randomUUID()}`, supplierId: supplier, supplierName: "Distribuidora QA", number: "123", items: [{ id: "1", code: "A1", description: "Cabo", unit: "UN", quantity: 2, costCents: 1500 }], totalCents: 3000 }, decisions: { "1": { action: "new" } }, receive: false });
  const created = await command(app, cookie, "payable.create", { payee: "Distribuidora QA", category: "purchase", purchaseId: purchase.id, installments: [{ amountCents: 1500, due: "2027-01-10" }, { amountCents: 1500, due: "2027-02-10" }] });
  assert.equal(created.purchaseId, purchase.id); assert.equal(created.sourceLabel, "Compra 123");
  assertError(await request(app, cookie, "payable.create", { payee: "Distribuidora QA", category: "purchase", purchaseId: purchase.id, installments: [{ amountCents: 3000, due: "2027-01-10" }] }), 409);
  assertError(await request(app, cookie, "payable.create", { payee: "Outro", category: "purchase", purchaseId: randomUUID(), installments: [{ amountCents: 3000, due: "2027-01-10" }] }), 404);
}));

test("PAY05 dados inválidos e falta de direito são recusados", async () => scenario(async (app, cookie) => {
  const ok = { payee: "Fornecedor QA", category: "utilities", installments: [{ amountCents: 1000, due: "2027-01-10" }] };
  for (const patch of [{ payee: "" }, { category: "lazer" }, { installments: [] }, { installments: Array.from({ length: 61 }, (_, i) => ({ amountCents: 100, due: `2030-01-${String((i % 28) + 1).padStart(2, "0")}` })) }, { installments: [{ amountCents: 0, due: "2027-01-10" }] }, { installments: [{ amountCents: 100, due: "2027-02-30" }] }, { installments: [{ amountCents: 100, due: "2027-02-10" }, { amountCents: 100, due: "2027-01-10" }] }, { extra: 1 }])
    assert.equal((await request(app, cookie, "payable.create", { ...ok, ...patch })).statusCode, 400, JSON.stringify(patch).slice(0, 100));
  const operator = await fixture.user("operator"), session = await login(app, operator);
  await fixture.control.migrationPool.query("UPDATE memberships SET permission_overrides=$1 WHERE user_id=$2 AND tenant_id=$3", [JSON.stringify({ "finance.read": true }), operator.id, TENANT_A]);
  assertError(await request(app, session.cookie, "payable.create", ok), 403);
  assert.equal((await app.instance.inject({ method: "GET", url: `${finBase}/payables`, headers: { cookie: session.cookie } })).statusCode, 200);
}));

test("PAY06 pagar em dinheiro exige o próprio caixa aberto", async () => scenario(async (app, cookie) => {
  const cash = await account(app, cookie, "cash"), created = await payable(app, cookie, { installments: [{ amountCents: 500, due: "2027-01-10" }] });
  const [row] = (await get(app, cookie, `payables?q=${encodeURIComponent(created.payee)}`)).items;
  assertError(await request(app, cookie, "payable.pay", { installmentId: row.id, amountCents: 500, accountId: cash.id }), 409);
  const shift = await command(app, cookie, "shift.open", { accountId: cash.id });
  await command(app, cookie, "cash.adjust", { accountId: cash.id, kind: "deposit", amountCents: 1000, reason: "Troco" });
  const paid = await command(app, cookie, "payable.pay", { installmentId: row.id, amountCents: 500, accountId: cash.id });
  assert.equal(paid.shiftId, shift.id); assert.equal(await balance(app, cookie, cash.id), 500);
}));

test("FLOW01 fluxo de caixa soma saldo, crediário, cartão e contas a pagar por dia", async () => scenario(async (app, cookie) => {
  // Datas em 2099 isolam este cenário dos demais na mesma empresa de teste.
  const { buyer, items } = await fixtureSale(app, cookie, 30000), bank = await account(app, cookie);
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 10000, installmentCount: 1, firstDue: "2099-03-10" }, payment: card(bank.id, 10000, { type: "credit", installments: 1, grossCents: 10000, netCents: 9500, firstDue: "2099-03-05" }) });
  await payable(app, cookie, { installments: [{ amountCents: 7000, due: "2099-03-07" }] });
  const flow = await get(app, cookie, "cashflow?from=2099-03-01&to=2099-03-31");
  assert.equal(flow.days.length, 31); assert.equal(typeof flow.openingCents, "number");
  const day = (date: string) => flow.days.find((row: any) => row.date === date);
  assert.deepEqual([day("2099-03-05").cardCents, day("2099-03-07").payablesCents, day("2099-03-10").receivablesCents], [9500, 7000, 20000]);
  assert.equal(day("2099-03-10").balanceCents - day("2099-03-04").balanceCents, 9500 - 7000 + 20000);
  for (const bad of ["cashflow?from=2099-03-10&to=2099-03-01", "cashflow?from=2099-01-01&to=2100-12-31", "cashflow?from=x&to=2099-01-01"])
    assert.equal((await app.instance.inject({ method: "GET", url: `${finBase}/${bad}`, headers: { cookie } })).statusCode, 400, bad);
}));

test("DRE01 resultado do mês mostra vendas, custo, taxas de cartão e despesas pagas por categoria", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), buyer = await createCustomer(app, cookie);
  const product = await command(app, cookie, "product.create", { sku: `DRE-${randomUUID()}`, name: `Produto ${randomUUID()}`, salePriceCents: 20000, costCents: 12000 });
  await command(app, cookie, "stock.receive", { productId: product.id, quantity: 1, reference: "Entrada" });
  const before = await get(app, cookie, "dre");
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items: [{ productId: product.id, quantity: 1, version: product.version }], deliver: true, terms: { downPaymentCents: 20000, installmentCount: 0 }, payment: card(bank.id, 20000, { type: "credit", installments: 2, grossCents: 20000, netCents: 19000, firstDue: "2099-01-10" }) });
  const created = await payable(app, cookie, { category: "utilities", installments: [{ amountCents: 800, due: "2027-01-10" }] });
  const funding = await fixtureSale(app, cookie, 5000);
  await command(app, cookie, "sale.checkout", { customerId: funding.buyer.id, items: funding.items, deliver: true, terms: { downPaymentCents: 5000, installmentCount: 0 }, payment: { amountCents: 5000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix" } });
  const [row] = (await get(app, cookie, `payables?q=${encodeURIComponent(created.payee)}`)).items;
  await command(app, cookie, "payable.pay", { installmentId: row.id, amountCents: 800, accountId: bank.id, reference: "Conta de luz" });
  const after = await get(app, cookie, "dre");
  assert.match(after.month, /^\d{4}-\d{2}$/);
  const diff = (key: string) => after[key] - before[key];
  assert.equal(diff("salesCents"), 25000); assert.equal(diff("costOfGoodsCents"), 12000); assert.equal(diff("cardFeesCents"), 1000);
  assert.equal((after.expenses.utilities ?? 0) - (before.expenses.utilities ?? 0), 800);
  assert.equal(after.resultCents, after.salesCents + after.servicesCents - after.costOfGoodsCents - after.cardFeesCents - after.expensesCents);
  assert.equal((await app.instance.inject({ method: "GET", url: `${finBase}/dre?month=2027-13`, headers: { cookie } })).statusCode, 400);
}));
