import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createFixture, login, authHeaders, createCustomer, TENANT_A, assertError, type Fixture, type TestApp } from "./helpers.ts";

// CARD01–CARD05 (cartão com recebíveis mensais da maquininha) e CRED01–CRED03 (aba crediário)
// definidos antes do código, a partir do pedido de 12/12/2026. Fixtures genéricas e isoladas.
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

test("CARD01 venda no crédito 12x gera 12 recebíveis mensais com bruto, líquido e taxa sem lançar na conta", async () => scenario(async (app, cookie) => {
  const { bank, buyer, sale } = await cardSale(app, cookie, 250000, { type: "credit", installments: 12, grossCents: 250000, netCents: 230000, firstDue: "2027-01-31" });
  assert.ok(sale.checkoutPaymentId);
  const payment = (await get(app, cookie, `payments/${sale.checkoutPaymentId}`)).payment;
  assert.equal(payment.method, "card"); assert.equal(payment.amountCents, 250000);
  assert.equal(payment.receipt.card.installments, 12); assert.equal(payment.receipt.card.feeCents, 20000);
  const overview = await get(app, cookie, `overview?customerId=${buyer.id}&status=all`);
  assert.equal(overview.items[0].outstandingCents, 0, "cliente quitado na hora");
  assert.equal(await balance(app, cookie, bank.id), 0, "dinheiro do cartão só entra quando a parcela cai");
  const list = await get(app, cookie, `card-receivables?saleId=${sale.id}&status=all&limit=100`);
  assert.equal(list.total, 12); assert.equal(list.items.length, 12);
  assert.deepEqual(list.items.slice(0, 3).map((row: any) => row.due), ["2027-01-31", "2027-02-28", "2027-03-31"]);
  assert.equal(list.items.reduce((sum: number, row: any) => sum + row.netCents, 0), 230000);
  assert.equal(list.items.reduce((sum: number, row: any) => sum + row.grossCents, 0), 250000);
  assert.equal(list.items.reduce((sum: number, row: any) => sum + row.feeCents, 0), 20000);
  assert.deepEqual(list.items.map((row: any) => row.netCents), [19167, 19167, 19167, 19167, 19167, 19167, 19167, 19167, 19166, 19166, 19166, 19166]);
  const first = list.items[0];
  assert.equal(first.number, 1); assert.equal(first.count, 12); assert.equal(first.cardType, "credit"); assert.equal(first.status, "open");
  assert.equal(first.customerName, buyer.name); assert.match(first.sourceLabel, /^Venda \d+$/); assert.equal(first.accountId, bank.id);
  assert.equal(list.months.length, 12); assert.deepEqual(list.months[0], { month: "2027-01", count: 1, grossCents: 20834, feeCents: 1667, netCents: 19167 });
}));

test("CARD02 marcar parcela como recebida lança o líquido na conta uma única vez", async () => scenario(async (app, cookie) => {
  const { bank, sale } = await cardSale(app, cookie, 30000, { type: "credit", installments: 3, grossCents: 30000, netCents: 28500, firstDue: "2027-02-10" });
  const rows = (await get(app, cookie, `card-receivables?saleId=${sale.id}&status=open`)).items;
  assert.equal(rows.length, 3);
  const attempt = randomUUID(), settled = await command(app, cookie, "card.settle", { receivableId: rows[0].id }, attempt);
  assert.equal(settled.status, "settled"); assert.ok(settled.settledAt);
  assert.equal(await balance(app, cookie, bank.id), 9500);
  assert.equal((await command(app, cookie, "card.settle", { receivableId: rows[0].id }, attempt)).id, rows[0].id);
  assert.equal(await balance(app, cookie, bank.id), 9500, "replay não duplica");
  assertError(await request(app, cookie, "card.settle", { receivableId: rows[0].id }), 409);
  const open = await get(app, cookie, `card-receivables?saleId=${sale.id}&status=open`);
  assert.equal(open.total, 2);
  const done = await get(app, cookie, `card-receivables?saleId=${sale.id}&status=settled`);
  assert.equal(done.total, 1); assert.equal(done.items[0].id, rows[0].id);
  const movements = (await get(app, cookie, `movements?accountId=${bank.id}`)).items;
  assert.equal(movements.length, 1); assert.equal(movements[0].amountCents, 9500); assert.equal(movements[0].cardReceivableId, rows[0].id);
}));

test("CARD03 débito vence em D+1 com parcela única e acréscimo cobrado do cliente aumenta o bruto", async () => scenario(async (app, cookie) => {
  const { sale } = await cardSale(app, cookie, 10000, { type: "debit", installments: 1, grossCents: 10000, netCents: 9900 });
  const rows = (await get(app, cookie, `card-receivables?saleId=${sale.id}&status=all`)).items;
  assert.equal(rows.length, 1); assert.equal(rows[0].feeCents, 100);
  const tomorrow = new Date(Date.now() + 86400000);
  const expected = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(tomorrow);
  assert.equal(rows[0].due, expected);
  const extra = await cardSale(app, cookie, 10000, { type: "credit", installments: 2, grossCents: 10800, netCents: 10000, firstDue: "2027-03-05" });
  const extraRows = (await get(app, cookie, `card-receivables?saleId=${extra.sale.id}&status=all`)).items;
  assert.equal(extraRows.reduce((sum: number, row: any) => sum + row.grossCents, 0), 10800);
  assert.equal(extraRows.reduce((sum: number, row: any) => sum + row.feeCents, 0), 800);
}));

test("CARD04 dados de cartão inválidos não criam venda, pagamento ou recebível", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), cash = await account(app, cookie, "cash"), { buyer, items } = await fixtureSale(app, cookie, 10000);
  const base = { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 10000, installmentCount: 0 } };
  const invalid = [
    card(bank.id, 10000, { type: "credit", installments: 2, grossCents: 10000, netCents: 10001, firstDue: "2027-01-10" }),
    card(bank.id, 10000, { type: "credit", installments: 2, grossCents: 9999, netCents: 9000, firstDue: "2027-01-10" }),
    card(bank.id, 10000, { type: "debit", installments: 2, grossCents: 10000, netCents: 9900 }),
    card(bank.id, 10000, { type: "credit", installments: 25, grossCents: 10000, netCents: 9000 }),
    card(bank.id, 10000, { type: "voucher", installments: 1, grossCents: 10000, netCents: 9000 }),
    card(bank.id, 10000, { type: "credit", installments: 1, grossCents: 10000, netCents: 0 }),
    card(bank.id, 10000, { type: "credit", installments: 1, grossCents: 10000, netCents: 9000, extra: true }),
    card(bank.id, 10000, { type: "credit", installments: 1, grossCents: 10000, netCents: 9000 }, { creditConfirmed: false }),
    { amountCents: 10000, method: "card", accountId: bank.id, creditConfirmed: true, reference: "sem dados" },
  ];
  for (const payment of invalid) assert.equal((await request(app, cookie, "sale.checkout", { ...base, payment })).statusCode, 400, JSON.stringify(payment));
  assert.notEqual((await request(app, cookie, "sale.checkout", { ...base, payment: card(cash.id, 10000, { type: "credit", installments: 1, grossCents: 10000, netCents: 9000 }) })).statusCode, 200);
  assert.equal((await request(app, cookie, "sale.checkout", { ...base, payment: { amountCents: 10000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "x", card: { type: "credit", installments: 1, grossCents: 10000, netCents: 9000 } } })).statusCode, 400);
  assert.equal((await get(app, cookie, `card-receivables?status=all&customerId=${buyer.id}`)).total, 0);
  assert.equal((await get(app, cookie, `overview?customerId=${buyer.id}&status=all`)).items.length, 0);
}));

test("CARD05 parcela do crediário pode ser recebida no cartão e gera recebível", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), { buyer, items } = await fixtureSale(app, cookie, 50000);
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 0, installmentCount: 1, firstDue: "2027-01-12" } });
  const payment = await command(app, cookie, "payment.receive", { customerId: buyer.id, ...card(bank.id, 50000, { type: "credit", installments: 2, grossCents: 50000, netCents: 48000, firstDue: "2027-02-12" }) });
  assert.equal(payment.method, "card"); assert.equal(payment.receipt.remainingCents, 0);
  const rows = (await get(app, cookie, "card-receivables?status=open&limit=100")).items.filter((row: any) => row.paymentId === payment.id);
  assert.deepEqual(rows.map((row: any) => [row.due, row.grossCents, row.netCents]), [["2027-02-12", 25000, 24000], ["2027-03-12", 25000, 24000]]);
  assert.equal(await balance(app, cookie, bank.id), 0);
}));

test("CRED01 venda com entrada em dinheiro fica ativa no crediário até quitar", async () => scenario(async (app, cookie) => {
  const cash = await account(app, cookie, "cash"), bank = await account(app, cookie), shift = await command(app, cookie, "shift.open", { accountId: cash.id });
  const { buyer, items } = await fixtureSale(app, cookie, 250000);
  const sale = await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 200000, installmentCount: 1, firstDue: "2100-01-12" },
    payment: { amountCents: 200000, method: "cash", accountId: cash.id, shiftId: shift.id, creditConfirmed: false } });
  const active = await get(app, cookie, `agreements?status=active&q=${encodeURIComponent(buyer.name)}`);
  assert.equal(active.total, 1);
  assert.deepEqual({ ...active.items[0], createdAt: undefined, agreementId: undefined }, { createdAt: undefined, agreementId: undefined, sourceType: "sale", sourceId: sale.id, sourceLabel: `Venda ${sale.number}`, customerId: buyer.id, customerName: buyer.name,
    principalCents: 250000, paidCents: 200000, balanceCents: 50000, overdueCents: 0, nextDue: "2100-01-12", installmentCount: 1, status: "active",
    // Fase 3 (13/12/2026): dias em atraso e telefone para o lembrete passam a fazer parte da linha do crediário.
    daysOverdue: 0, customerPhone: buyer.phone ?? "" });
  assert.equal(active.items[0].agreementId, sale.agreementId);
  assert.equal((await get(app, cookie, `agreements?status=settled&q=${encodeURIComponent(buyer.name)}`)).total, 0);
  await command(app, cookie, "payment.receive", { customerId: buyer.id, sourceType: "sale", sourceId: sale.id, amountCents: 50000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix fictício" });
  assert.equal((await get(app, cookie, `agreements?status=active&q=${encodeURIComponent(buyer.name)}`)).total, 0);
  const settled = await get(app, cookie, `agreements?status=settled&q=${encodeURIComponent(buyer.name)}`);
  assert.equal(settled.total, 1); assert.equal(settled.items[0].status, "settled"); assert.equal(settled.items[0].balanceCents, 0); assert.equal(settled.items[0].nextDue, null);
}));

test("CRED02 crediário vencido aparece em atraso e no filtro de ativas", async () => scenario(async (app, cookie) => {
  const { buyer, items } = await fixtureSale(app, cookie, 9000);
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 0, installmentCount: 3, firstDue: "2020-01-10" } });
  const overdue = await get(app, cookie, `agreements?status=overdue&q=${encodeURIComponent(buyer.name)}`);
  assert.equal(overdue.total, 1); assert.equal(overdue.items[0].status, "overdue"); assert.equal(overdue.items[0].overdueCents, 9000); assert.equal(overdue.items[0].nextDue, "2020-01-10");
  assert.equal((await get(app, cookie, `agreements?status=active&q=${encodeURIComponent(buyer.name)}`)).total, 1);
  assert.equal((await get(app, cookie, `agreements?status=all&q=${encodeURIComponent(buyer.name)}`)).total, 1);
}));

test("CRED03 filtros inválidos e leitura sem permissão são recusados", async () => scenario(async (app, cookie) => {
  for (const resource of ["agreements?status=quitada", "card-receivables?status=overdue", "card-receivables?saleId=abc", "agreements?saleId=" + randomUUID()]) {
    assert.equal((await app.instance.inject({ method: "GET", url: `${finBase}/${resource}`, headers: { cookie } })).statusCode, 400, resource);
  }
  const anonymous = await app.instance.inject({ method: "GET", url: `${finBase}/agreements` });
  assert.equal(anonymous.statusCode, 401);
}));
