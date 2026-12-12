import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createFixture, login, authHeaders, createCustomer, TENANT_A, assertError, type Fixture, type TestApp } from "./helpers.ts";

// REV01–REV05: estorno de recebimento (Fase 1 do planejamento de 12/12/2026), definidos antes do código.
// O estorno é um evento novo: nada é apagado; parcelas voltam a ficar abertas e a conta recebe o lançamento contrário.
let fixture: Fixture;
before(async () => {
  fixture = await createFixture();
  // Relatórios exigem empresa admitida, como em receipt-reports.test.ts.
  await fixture.a.migrationPool.query("INSERT INTO tenant_admission(singleton,slot_id,tenant_id,claimed_at) VALUES(true,$1,$2,clock_timestamp())", [randomUUID(), TENANT_A]);
});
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
async function crediario(app: TestApp, cookie: string, price: number, count = 2) {
  const { buyer, items } = await fixtureSale(app, cookie, price);
  const sale = await command(app, cookie, "sale.checkout", { customerId: buyer.id, items, deliver: true, terms: { downPaymentCents: 0, installmentCount: count, firstDue: "2100-01-10" } });
  return { buyer, sale };
}
async function openBalance(app: TestApp, cookie: string, customerId: string) {
  return (await get(app, cookie, `installments?customerId=${customerId}&status=all&limit=100`)).items.map((row: any) => row.balanceCents);
}

test("REV01 estorno de Pix reabre as parcelas, devolve o saldo da conta e é idempotente", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), { buyer } = await crediario(app, cookie, 20000);
  const payment = await command(app, cookie, "payment.receive", { customerId: buyer.id, amountCents: 15000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix fictício" });
  assert.deepEqual(await openBalance(app, cookie, buyer.id), [0, 5000]); assert.equal(await balance(app, cookie, bank.id), 15000);
  const attempt = randomUUID(), reversed = await command(app, cookie, "payment.reverse", { paymentId: payment.id, reason: "Pix lançado no cliente errado" }, attempt);
  assert.equal(reversed.id, payment.id); assert.equal(reversed.reversal.reason, "Pix lançado no cliente errado"); assert.ok(reversed.reversal.at); assert.ok(reversed.reversal.by);
  assert.deepEqual(await openBalance(app, cookie, buyer.id), [10000, 10000]);
  assert.equal(await balance(app, cookie, bank.id), 0);
  assert.equal((await command(app, cookie, "payment.reverse", { paymentId: payment.id, reason: "Pix lançado no cliente errado" }, attempt)).id, payment.id);
  assert.equal(await balance(app, cookie, bank.id), 0, "replay não duplica o estorno");
  assertError(await request(app, cookie, "payment.reverse", { paymentId: payment.id, reason: "Outra tentativa" }), 409);
  const overview = await get(app, cookie, `overview?customerId=${buyer.id}&status=all`);
  assert.equal(overview.items[0].outstandingCents, 20000); assert.equal(overview.items[0].paidCents, 0);
  const listed = (await get(app, cookie, `payments?customerId=${buyer.id}`)).items;
  assert.equal(listed.length, 1, "o pagamento continua no histórico"); assert.equal(listed[0].reversal.reason, "Pix lançado no cliente errado");
  const movements = (await get(app, cookie, `movements?accountId=${bank.id}`)).items;
  assert.deepEqual(movements.map((row: any) => row.amountCents).sort((a: number, b: number) => a - b), [-15000, 15000]);
  assert.equal(movements.find((row: any) => row.amountCents < 0).reversalOf, payment.id);
  const agreements = await get(app, cookie, `agreements?status=active&q=${encodeURIComponent(buyer.name)}`);
  assert.equal(agreements.items[0].paidCents, 0); assert.equal(agreements.items[0].balanceCents, 20000);
}));

test("REV02 estorno em dinheiro exige o próprio caixa aberto e entra no esperado do turno", async () => scenario(async (app, cookie) => {
  const cash = await account(app, cookie, "cash"), { buyer } = await crediario(app, cookie, 8000, 1);
  const shift = await command(app, cookie, "shift.open", { accountId: cash.id });
  const payment = await command(app, cookie, "payment.receive", { customerId: buyer.id, amountCents: 8000, method: "cash", accountId: cash.id, shiftId: shift.id, creditConfirmed: false });
  const closed = await command(app, cookie, "shift.close", { id: shift.id, version: shift.version, countedCents: 8000 });
  assertError(await request(app, cookie, "payment.reverse", { paymentId: payment.id, reason: "Cliente desistiu" }), 409);
  const again = await command(app, cookie, "shift.open", { accountId: cash.id });
  const reversed = await command(app, cookie, "payment.reverse", { paymentId: payment.id, reason: "Cliente desistiu" });
  assert.equal(reversed.reversal.shiftId, again.id);
  const end = await command(app, cookie, "shift.close", { id: again.id, version: again.version, countedCents: 0 });
  assert.equal(closed.expectedCents, 8000); assert.equal(end.expectedCents, 0); assert.equal(end.differenceCents, 0);
  assert.deepEqual(await openBalance(app, cookie, buyer.id), [8000]);
}));

test("REV03 estorno de cartão cancela os recebíveis em aberto e é bloqueado se alguma parcela já caiu", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie);
  const first = await crediario(app, cookie, 30000, 1);
  const payment = await command(app, cookie, "payment.receive", { customerId: first.buyer.id, amountCents: 30000, method: "card", accountId: bank.id, creditConfirmed: true, reference: "NSU 1", card: { type: "credit", installments: 3, grossCents: 30000, netCents: 28500, firstDue: "2100-02-10" } });
  await command(app, cookie, "payment.reverse", { paymentId: payment.id, reason: "Venda cancelada na maquininha" });
  const rows = (await get(app, cookie, `card-receivables?customerId=${first.buyer.id}&status=all`)).items;
  assert.equal(rows.length, 3); assert.ok(rows.every((row: any) => row.status === "reversed"));
  assert.equal((await get(app, cookie, `card-receivables?customerId=${first.buyer.id}&status=open`)).total, 0);
  assert.equal((await get(app, cookie, `card-receivables?customerId=${first.buyer.id}&status=reversed`)).total, 3);
  assertError(await request(app, cookie, "card.settle", { receivableId: rows[0].id }), 409);
  assert.deepEqual(await openBalance(app, cookie, first.buyer.id), [30000]);
  assert.equal(await balance(app, cookie, bank.id), 0);
  const second = await crediario(app, cookie, 20000, 1);
  const paid = await command(app, cookie, "payment.receive", { customerId: second.buyer.id, amountCents: 20000, method: "card", accountId: bank.id, creditConfirmed: true, reference: "NSU 2", card: { type: "credit", installments: 2, grossCents: 20000, netCents: 19000, firstDue: "2100-02-10" } });
  const open = (await get(app, cookie, `card-receivables?customerId=${second.buyer.id}&status=open`)).items;
  await command(app, cookie, "card.settle", { receivableId: open[0].id });
  assertError(await request(app, cookie, "payment.reverse", { paymentId: paid.id, reason: "Tarde demais" }), 409);
}));

test("REV04 estorno exige motivo, pagamento existente e direito próprio", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), { buyer } = await crediario(app, cookie, 5000, 1);
  const payment = await command(app, cookie, "payment.receive", { customerId: buyer.id, amountCents: 5000, method: "transfer", accountId: bank.id, creditConfirmed: true, reference: "TED fictícia" });
  for (const data of [{ paymentId: payment.id }, { paymentId: payment.id, reason: "  " }, { paymentId: payment.id, reason: "ab" }, { paymentId: payment.id, reason: "x".repeat(301) }, { paymentId: "abc", reason: "Motivo válido" }, { paymentId: payment.id, reason: "Motivo válido", extra: 1 }])
    assert.equal((await request(app, cookie, "payment.reverse", data)).statusCode, 400, JSON.stringify(data));
  assertError(await request(app, cookie, "payment.reverse", { paymentId: randomUUID(), reason: "Motivo válido" }), 404);
  const operator = await fixture.user("operator"), session = await login(app, operator);
  await fixture.control.migrationPool.query("UPDATE memberships SET permission_overrides=$1 WHERE user_id=$2 AND tenant_id=$3", [JSON.stringify({ "finance.read": true, "finance.receive": true }), operator.id, TENANT_A]);
  assertError(await request(app, session.cookie, "payment.reverse", { paymentId: payment.id, reason: "Sem direito" }), 403);
  await fixture.control.migrationPool.query("UPDATE memberships SET permission_overrides=$1 WHERE user_id=$2 AND tenant_id=$3", [JSON.stringify({ "finance.read": true, "finance.receive": true, "finance.reverse": true }), operator.id, TENANT_A]);
  assert.equal((await request(app, session.cookie, "payment.reverse", { paymentId: payment.id, reason: "Com direito" })).statusCode, 200);
}));

test("REV05 recibo de pagamento estornado continua disponível e relatórios não contam o valor", async () => scenario(async (app, cookie) => {
  const bank = await account(app, cookie), { buyer } = await crediario(app, cookie, 7000, 1);
  const payment = await command(app, cookie, "payment.receive", { customerId: buyer.id, amountCents: 7000, method: "pix", accountId: bank.id, creditConfirmed: true, reference: "Pix fictício" });
  await command(app, cookie, "payment.reverse", { paymentId: payment.id, reason: "Pix devolvido" });
  const detail = (await get(app, cookie, `payments/${payment.id}`)).payment;
  assert.equal(detail.receipt.code, payment.receipt.code); assert.equal(detail.reversal.reason, "Pix devolvido");
  const day = payment.receipt.receivedOn;
  const report = await app.instance.inject({ method: "GET", url: `/api/v1/tenants/${TENANT_A}/reports/receipts?from=${day}&to=${day}&q=${encodeURIComponent(buyer.name)}`, headers: { cookie } });
  assert.equal(report.statusCode, 200, report.body); assert.deepEqual(report.json().totals, { count: 0, amountCents: 0 });
}));
