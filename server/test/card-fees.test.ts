import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createFixture, login, authHeaders, createCustomer, TENANT_A, assertError, type Fixture, type TestApp } from "./helpers.ts";

// FEE01–FEE03 (taxas da maquininha) e LOT01–LOT02 (baixa em lote), Fase 1 do planejamento de 12/12/2026, antes do código.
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


test("FEE01 taxa cadastrada por maquininha e faixa de parcelas fica disponível e a mais recente vale", async () => scenario(async (app, cookie) => {
  const machine = `Maquininha ${randomUUID().slice(0, 8)}`;
  const credit = await command(app, cookie, "cardFee.set", { machine, type: "credit", minInstallments: 2, maxInstallments: 6, feeBps: 499, firstDueDays: 30 });
  assert.equal(credit.machine, machine); assert.equal(credit.feeBps, 499); assert.equal(credit.active, true);
  await command(app, cookie, "cardFee.set", { machine, type: "debit", minInstallments: 1, maxInstallments: 1, feeBps: 99, firstDueDays: 1 });
  await command(app, cookie, "cardFee.set", { machine, type: "credit", minInstallments: 2, maxInstallments: 6, feeBps: 459, firstDueDays: 30 });
  const fees = (await get(app, cookie, "card-fees")).items.filter((row: any) => row.machine === machine);
  assert.deepEqual(fees.map((row: any) => [row.type, row.minInstallments, row.maxInstallments, row.feeBps, row.firstDueDays]).sort(), [["credit", 2, 6, 459, 30], ["debit", 1, 1, 99, 1]]);
}));

test("FEE02 taxa pode ser desativada e some da lista sem apagar o histórico", async () => scenario(async (app, cookie) => {
  const machine = `Maquininha ${randomUUID().slice(0, 8)}`;
  await command(app, cookie, "cardFee.set", { machine, type: "credit", minInstallments: 1, maxInstallments: 1, feeBps: 300, firstDueDays: 30 });
  const off = await command(app, cookie, "cardFee.set", { machine, type: "credit", minInstallments: 1, maxInstallments: 1, active: false });
  assert.equal(off.active, false);
  assert.equal((await get(app, cookie, "card-fees")).items.filter((row: any) => row.machine === machine).length, 0);
}));

test("FEE03 taxa inválida é recusada", async () => scenario(async (app, cookie) => {
  const base = { machine: "Maquininha QA", type: "credit", minInstallments: 2, maxInstallments: 6, feeBps: 499, firstDueDays: 30 };
  for (const patch of [{ machine: "" }, { type: "voucher" }, { minInstallments: 0 }, { maxInstallments: 25 }, { minInstallments: 7 }, { feeBps: 10001 }, { feeBps: -1 }, { firstDueDays: 400 }, { type: "debit", maxInstallments: 2 }, { extra: 1 }])
    assert.equal((await request(app, cookie, "cardFee.set", { ...base, ...patch })).statusCode, 400, JSON.stringify(patch));
}));

test("LOT01 baixa em lote lança o líquido de cada parcela numa operação e recusa parcela já baixada", async () => scenario(async (app, cookie) => {
  const { bank, sale } = await cardSale(app, cookie, 30000, { type: "credit", installments: 3, grossCents: 30000, netCents: 28500, firstDue: "2027-02-10" });
  const rows = (await get(app, cookie, `card-receivables?saleId=${sale.id}&status=open`)).items;
  const settled = await command(app, cookie, "card.settle", { receivableIds: [rows[0].id, rows[1].id] });
  assert.equal(settled.id, rows[0].id);
  assert.equal(await balance(app, cookie, bank.id), 19000);
  assert.equal((await get(app, cookie, `card-receivables?saleId=${sale.id}&status=settled`)).total, 2);
  assertError(await request(app, cookie, "card.settle", { receivableIds: [rows[1].id, rows[2].id] }), 409);
  assert.equal(await balance(app, cookie, bank.id), 19000, "falha não baixa parcialmente");
}));

test("LOT02 lote vazio, repetido, acima de 100 ou com os dois formatos é recusado", async () => scenario(async (app, cookie) => {
  const id = randomUUID();
  for (const data of [{ receivableIds: [] }, { receivableIds: [id, id] }, { receivableIds: Array.from({ length: 101 }, () => randomUUID()) }, { receivableId: id, receivableIds: [id] }, { receivableIds: ["abc"] }])
    assert.equal((await request(app, cookie, "card.settle", data)).statusCode, 400, JSON.stringify(data).slice(0, 80));
  assertError(await request(app, cookie, "card.settle", { receivableIds: [id] }), 404);
}));
