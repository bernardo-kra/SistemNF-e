import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createFixture, login, authHeaders, createCustomer, TENANT_A, assertError, type Fixture, type TestApp } from "./helpers.ts";

// LIM01–LIM04 (limite de crédito por cliente) e LATE01 (dias em atraso, sem multa nem juros por decisão do usuário
// em 13/12/2026), Fase 3 do planejamento, definidos antes do código. Fixtures genéricas e isoladas.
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

async function credit(app: TestApp, cookie: string, customerId: string) { return get(app, cookie, `credit?customerId=${customerId}`); }
const fiado = (amount: number, firstDue = "2100-01-10") => ({ downPaymentCents: 0, installmentCount: 1, firstDue });

test("LIM01 sem limite cadastrado o crédito é livre e a leitura mostra o em aberto", async () => scenario(async (app, cookie) => {
  const { buyer, items } = await fixtureSale(app, cookie, 30000);
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: fiado(30000) });
  const value = await credit(app, cookie, buyer.id);
  assert.deepEqual({ limitCents: value.limitCents, openCents: value.openCents, availableCents: value.availableCents, overdueCents: value.overdueCents, daysOverdue: value.daysOverdue }, { limitCents: null, openCents: 30000, availableCents: null, overdueCents: 0, daysOverdue: 0 });
}));

test("LIM02 venda a prazo acima do limite é recusada; a entrada paga não conta no limite", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), { buyer, items } = await fixtureSale(app, cookie, 50000);
  const set = await command(app, cookie, "creditLimit.set", { customerId: buyer.id, limitCents: 20000 });
  assert.equal(set.limitCents, 20000); assert.equal(set.customerId, buyer.id);
  const refused = await request(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: fiado(50000) });
  assertError(refused, 409); assert.equal(refused.json().error.code, "CREDIT_LIMIT");
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 30000, installmentCount: 1, firstDue: "2100-01-10" },
    payment: { amountCents: 30000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix fictício" } });
  const value = await credit(app, cookie, buyer.id);
  assert.equal(value.openCents, 20000); assert.equal(value.availableCents, 0);
  const second = await fixtureSale(app, cookie, 100);
  assertError(await request(app, cookie, "sale.checkout", { customerId: buyer.id, items: second.items, deliver: true, terms: fiado(100) }), 409);
}));

test("LIM03 quem gerencia contas pode liberar acima do limite; operador não", async () => scenario(async (app, cookie) => {
  const { buyer, items } = await fixtureSale(app, cookie, 5000);
  await command(app, cookie, "creditLimit.set", { customerId: buyer.id, limitCents: 1000 });
  const sale = await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { ...fiado(5000), allowOverLimit: true } });
  assert.ok(sale.agreementId);
  const operator = await fixture.user("operator"), session = await login(app, operator);
  await fixture.control.migrationPool.query("UPDATE memberships SET permission_overrides=$1 WHERE user_id=$2 AND tenant_id=$3", [JSON.stringify({ "finance.read": true, "finance.agreements.create": true, "sales.create": true, "sales.deliver": true, "products.read": true, "stock.read": true, "customers.read": true }), operator.id, TENANT_A]);
  const other = await fixtureSale(app, cookie, 5000);
  assertError(await request(app, session.cookie, "sale.checkout", { customerId: buyer.id, items: other.items, deliver: true, terms: { ...fiado(5000), allowOverLimit: true } }), 403);
  assertError(await request(app, session.cookie, "creditLimit.set", { customerId: buyer.id, limitCents: 999999 }), 403);
  // Remover o limite (null) volta ao crédito livre.
  await command(app, cookie, "creditLimit.set", { customerId: buyer.id, limitCents: null });
  assert.equal((await credit(app, cookie, buyer.id)).limitCents, null);
}));

test("LIM04 dados inválidos são recusados", async () => scenario(async (app, cookie) => {
  const buyer = await createCustomer(app, cookie);
  for (const data of [{ customerId: buyer.id, limitCents: -1 }, { customerId: buyer.id, limitCents: 1.5 }, { customerId: buyer.id }, { customerId: "x", limitCents: 1 }, { customerId: buyer.id, limitCents: 1, extra: true }])
    assert.equal((await request(app, cookie, "creditLimit.set", data)).statusCode, 400, JSON.stringify(data));
  assertError(await request(app, cookie, "creditLimit.set", { customerId: randomUUID(), limitCents: 1 }), 404);
  assert.equal((await app.instance.inject({ method: "GET", url: `${finBase}/credit`, headers: { cookie } })).statusCode, 400);
}));

test("LATE01 atraso aparece em dias, sem multa nem juros somados ao saldo", async () => scenario(async (app, cookie) => {
  const { buyer, items } = await fixtureSale(app, cookie, 9000);
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 0, installmentCount: 3, firstDue: "2020-01-10" } });
  const list = await get(app, cookie, `agreements?status=overdue&q=${encodeURIComponent(buyer.name)}`);
  const expected = Math.round((Date.parse(`${list.asOf}T12:00:00Z`) - Date.parse("2020-01-10T12:00:00Z")) / 86400000);
  assert.equal(list.items[0].daysOverdue, expected); assert.equal(list.items[0].balanceCents, 9000);
  assert.equal(list.items[0].customerPhone, "");
  const installments = await get(app, cookie, `installments?customerId=${buyer.id}&status=overdue`);
  assert.equal(installments.items[0].daysOverdue, expected); assert.equal(installments.items[0].balanceCents, 3000);
  const value = await credit(app, cookie, buyer.id);
  assert.equal(value.daysOverdue, expected); assert.equal(value.overdueCents, 9000); assert.equal(value.openCents, 9000);
}));
