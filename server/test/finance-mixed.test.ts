import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createFixture, login, authHeaders, createCustomer, TENANT_A, assertError, type Fixture, type TestApp } from "./helpers.ts";

// MIX01–MIX03: pagamento misto na mesma venda (Fase 1, 12/12/2026), antes do código.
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


test("MIX01 venda paga com dinheiro, Pix e cartão quita a entrada com três recebimentos", async () => scenario(async (app, cookie) => {
  const cash = await account(app, cookie, "cash"), bank = await account(app, cookie), shift = await command(app, cookie, "shift.open", { accountId: cash.id });
  const { buyer, items } = await fixtureSale(app, cookie, 30000);
  const sale = await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 30000, installmentCount: 0 }, payments: [
    { amountCents: 10000, method: "cash", accountId: cash.id, shiftId: shift.id, creditConfirmed: false, tenderedCents: 12000 },
    { amountCents: 5000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix fictício" },
    card(bank.id, 15000, { type: "credit", installments: 3, grossCents: 15000, netCents: 14400, firstDue: "2027-02-10" }),
  ] });
  assert.equal(sale.checkoutPaymentIds.length, 3); assert.equal(sale.checkoutPaymentId, sale.checkoutPaymentIds[0]);
  assert.equal((await get(app, cookie, `overview?customerId=${buyer.id}&status=all`)).items[0].outstandingCents, 0);
  assert.equal(await balance(app, cookie, cash.id), 10000); assert.equal(await balance(app, cookie, bank.id), 5000);
  const listed = (await get(app, cookie, `payments?customerId=${buyer.id}`)).items;
  assert.deepEqual(listed.map((row: any) => row.method).sort(), ["card", "cash", "pix"]);
  assert.equal(listed.find((row: any) => row.method === "cash").receipt.changeCents, 2000);
  assert.equal((await get(app, cookie, `card-receivables?saleId=${sale.id}&status=open`)).total, 3);
}));

test("MIX02 entrada parcial com dois meios deixa o restante no crediário", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), { buyer, items } = await fixtureSale(app, cookie, 250000);
  const sale = await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 200000, installmentCount: 1, firstDue: "2100-01-12" }, payments: [
    { amountCents: 150000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix 1" },
    { amountCents: 50000, method: "transfer", accountId: bank.id, creditConfirmed: true, reference: "TED 1" },
  ] });
  const active = await get(app, cookie, `agreements?status=active&q=${encodeURIComponent(buyer.name)}`);
  assert.equal(active.items[0].sourceId, sale.id); assert.equal(active.items[0].paidCents, 200000); assert.equal(active.items[0].balanceCents, 50000);
}));

test("MIX03 soma diferente da entrada, formatos misturados ou meio inválido não gravam nada", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), { buyer, items } = await fixtureSale(app, cookie, 10000);
  const pix = (amountCents: number, patch: Record<string, unknown> = {}) => ({ amountCents, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix", ...patch });
  const base = { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 10000, installmentCount: 0 } };
  for (const patch of [{ payments: [pix(4000), pix(5000)] }, { payments: [] }, { payments: Array.from({ length: 6 }, () => pix(2000)).slice(0, 6) }, { payment: pix(10000), payments: [pix(10000)] }, { payments: [pix(5000), pix(5000, { creditConfirmed: false })] }, { payments: [pix(5000), pix(5000, { extra: true })] }])
    assert.equal((await request(app, cookie, "sale.checkout", { ...base, ...patch })).statusCode, 400, JSON.stringify(patch).slice(0, 120));
  assert.equal((await get(app, cookie, `overview?customerId=${buyer.id}&status=all`)).items.length, 0);
  assert.equal(await balance(app, cookie, bank.id), 0);
}));
