import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createFixture, login, authHeaders, createCustomer, TENANT_A, assertError, type Fixture, type TestApp } from "./helpers.ts";

// ADJ01–ADJ05: sangria, suprimento e transferência entre contas (Fase 1, 12/12/2026), antes do código.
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
async function receivedCash(app: TestApp, cookie: string, amountCents: number) {
  const cash = await account(app, cookie, "cash"), shift = await command(app, cookie, "shift.open", { accountId: cash.id });
  const buyer = await createCustomer(app, cookie);
  const product = await command(app, cookie, "product.create", { sku: `ADJ-${randomUUID()}`, name: `Produto ${randomUUID()}`, salePriceCents: amountCents });
  await command(app, cookie, "stock.receive", { productId: product.id, quantity: 1, reference: "Entrada fictícia" });
  await command(app, cookie, "sale.checkout", { customerId: buyer.id, items: [{ productId: product.id, quantity: 1, version: product.version }], deliver: true, terms: { downPaymentCents: amountCents, installmentCount: 0 }, payment: { amountCents, method: "cash", accountId: cash.id, shiftId: shift.id, creditConfirmed: false } });
  return { cash, shift };
}

test("ADJ01 sangria e suprimento mudam o saldo do caixa e o esperado no fechamento", async () => scenario(async (app, cookie) => {
  const { cash, shift } = await receivedCash(app, cookie, 10000);
  const out = await command(app, cookie, "cash.adjust", { accountId: cash.id, kind: "withdrawal", amountCents: 6000, reason: "Sangria para o cofre" });
  assert.equal(out.kind, "withdrawal"); assert.equal(out.amountCents, 6000); assert.equal(out.shiftId, shift.id);
  await command(app, cookie, "cash.adjust", { accountId: cash.id, kind: "deposit", amountCents: 2000, reason: "Troco inicial" });
  assert.equal(await balance(app, cookie, cash.id), 6000);
  const closed = await command(app, cookie, "shift.close", { id: shift.id, version: shift.version, countedCents: 6000 });
  assert.equal(closed.expectedCents, 6000); assert.equal(closed.differenceCents, 0);
  const movements = (await get(app, cookie, `movements?accountId=${cash.id}`)).items;
  assert.deepEqual(movements.map((row: any) => row.amountCents).sort((a: number, b: number) => a - b), [-6000, 2000, 10000]);
  assert.ok(movements.filter((row: any) => row.adjustmentId).length === 2);
}));

test("ADJ02 sangria exige caixa aberto pela própria pessoa e não deixa o caixa negativo", async () => scenario(async (app, cookie) => {
  const { cash, shift } = await receivedCash(app, cookie, 5000);
  assertError(await request(app, cookie, "cash.adjust", { accountId: cash.id, kind: "withdrawal", amountCents: 5001, reason: "Maior que o saldo" }), 409);
  await command(app, cookie, "shift.close", { id: shift.id, version: shift.version, countedCents: 5000 });
  assertError(await request(app, cookie, "cash.adjust", { accountId: cash.id, kind: "deposit", amountCents: 100, reason: "Caixa fechado" }), 409);
  const bank = await account(app, cookie);
  assertError(await request(app, cookie, "cash.adjust", { accountId: bank.id, kind: "deposit", amountCents: 100, reason: "Conta banco" }), 409);
}));

test("ADJ03 transferência do caixa para o banco sai de um e entra no outro com o mesmo valor", async () => scenario(async (app, cookie) => {
  const { cash, shift } = await receivedCash(app, cookie, 9000), bank = await account(app, cookie);
  const attempt = randomUUID(), moved = await command(app, cookie, "account.transfer", { fromAccountId: cash.id, toAccountId: bank.id, amountCents: 8000, reason: "Depósito no banco" }, attempt);
  assert.equal(moved.kind, "transfer"); assert.equal(moved.targetAccountId, bank.id); assert.equal(moved.shiftId, shift.id);
  assert.equal(await command(app, cookie, "account.transfer", { fromAccountId: cash.id, toAccountId: bank.id, amountCents: 8000, reason: "Depósito no banco" }, attempt).then((row) => row.id), moved.id);
  assert.equal(await balance(app, cookie, cash.id), 1000); assert.equal(await balance(app, cookie, bank.id), 8000);
  assertError(await request(app, cookie, "account.transfer", { fromAccountId: bank.id, toAccountId: cash.id, amountCents: 8001, reason: "Sem saldo" }), 409);
}));

test("ADJ04 dados inválidos são recusados", async () => scenario(async (app, cookie) => {
  const { cash } = await receivedCash(app, cookie, 1000), bank = await account(app, cookie);
  for (const data of [{ accountId: cash.id, kind: "loan", amountCents: 100, reason: "Tipo inválido" }, { accountId: cash.id, kind: "deposit", amountCents: 0, reason: "Zero" }, { accountId: cash.id, kind: "deposit", amountCents: 100, reason: "" }, { accountId: cash.id, kind: "deposit", amountCents: 100, reason: "ok", extra: 1 }])
    assert.equal((await request(app, cookie, "cash.adjust", data)).statusCode, 400, JSON.stringify(data));
  for (const data of [{ fromAccountId: bank.id, toAccountId: bank.id, amountCents: 100, reason: "Mesma conta" }, { fromAccountId: cash.id, toAccountId: bank.id, amountCents: -1, reason: "Negativo" }, { fromAccountId: cash.id, toAccountId: bank.id, amountCents: 100 }])
    assert.equal((await request(app, cookie, "account.transfer", data)).statusCode, 400, JSON.stringify(data));
}));

test("ADJ05 sangria e transferência exigem direitos de caixa e de contas", async () => scenario(async (app, cookie) => {
  const { cash } = await receivedCash(app, cookie, 1000), bank = await account(app, cookie);
  const operator = await fixture.user("operator"), session = await login(app, operator);
  await fixture.control.migrationPool.query("UPDATE memberships SET permission_overrides=$1 WHERE user_id=$2 AND tenant_id=$3", [JSON.stringify({ "finance.read": true }), operator.id, TENANT_A]);
  assertError(await request(app, session.cookie, "cash.adjust", { accountId: cash.id, kind: "deposit", amountCents: 100, reason: "Sem direito" }), 403);
  assertError(await request(app, session.cookie, "account.transfer", { fromAccountId: cash.id, toAccountId: bank.id, amountCents: 100, reason: "Sem direito" }), 403);
}));
