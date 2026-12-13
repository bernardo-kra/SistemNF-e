import { expect, test, type Page } from "@playwright/test";
import { selectSaleProduct } from "./helpers/product-choice";

// LATE-UI01, BOOK-UI01, LIM-UI01–02 (Fase 3, 13/12/2026): atraso em dias, lembrete, carnê e limite de crédito. API controlada, sem dados reais.
const tenantId = "10000000-0000-4000-8000-000000000001";
const customer = { id: "10000000-0000-4000-8000-000000000010", name: "Cliente cartão QA", type: "Pessoa física", active: true, version: 1 };
const product = { id: "10000000-0000-4000-8000-000000000020", name: "Notebook QA", sku: "NOTE-QA", salePriceCents: 250000, costCents: 150000, active: true, serialized: false, unit: "UN", version: 1, stock: { physical: 2, reserved: 0, available: 2, version: 1 } };
const bank = { id: "10000000-0000-4000-8000-000000000030", name: "Banco QA", type: "bank", active: true, balanceCents: 0, version: 1 };
const cash = { id: "10000000-0000-4000-8000-000000000031", name: "Caixa QA", type: "cash", active: true, balanceCents: 10000, version: 1 };
const all = ["finance.cash.manage", "finance.accounts.manage", "customers.read", "customers.create", "products.read", "stock.read", "sales.read", "sales.create", "sales.deliver", "finance.read", "finance.agreements.create", "finance.receive", "finance.reverse"];
const agreement0 = { agreementId: "agreement-qa", sourceType: "sale", sourceId: "sale-qa", sourceLabel: "Venda 42", customerId: customer.id, customerName: customer.name, principalCents: 250000, paidCents: 200000, balanceCents: 50000, overdueCents: 0, nextDue: "2027-01-12", installmentCount: 1, status: "active", createdAt: "2026-12-12T12:00:00Z" };
const agreement = { ...agreement0, status: "overdue", overdueCents: 50000, daysOverdue: 12, customerPhone: "(11) 98888-7777" };
let creditState: any = { customerId: customer.id, limitCents: 100000, openCents: 80000, availableCents: 20000, overdueCents: 0, daysOverdue: 0 };
const receivable = (number: number, status = "open") => ({ id: `10000000-0000-4000-8000-00000000010${number}`, paymentId: "pay-card", cardSaleId: "card-sale", accountId: bank.id, accountName: bank.name, customerId: customer.id, customerName: customer.name, sourceLabel: "Venda 43", cardType: "credit", reference: "NSU 1", number, count: 2, grossCents: 5000, netCents: 4800, feeCents: 200, due: `2027-0${number}-10`, status, settledAt: status === "settled" ? "2027-01-10T12:00:00Z" : null, settledBy: null });
const pixPayment = { id: "10000000-0000-4000-8000-000000000060", customerId: customer.id, amountCents: 50000, method: "pix", accountId: bank.id, reversal: null, receipt: { code: "REC-QA", companyName: "Loja QA", customerName: customer.name, amountCents: 50000, method: "pix", accountName: bank.name, receivedAt: "2026-12-12T12:00:00Z", receivedBy: "owner-qa", reference: "Pix QA", tenderedCents: 50000, changeCents: 0, allocations: [], remainingCents: 0 } };

async function connected(page: Page, rights = all) {
  const commands: any[] = [], queries: string[] = [];
  let cards = [receivable(1), receivable(2)], payments: any[] = [pixPayment];
  await page.route("http://127.0.0.1:4000/**", async (route) => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const headers = { "access-control-allow-origin": "http://127.0.0.1:3000", "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,PATCH,OPTIONS" };
    if (request.method() === "OPTIONS") { await route.fulfill({ status: 204, headers }); return; }
    queries.push(`${request.method()} ${path}${url.search}`);
    const pageData = (items: any[]) => ({ tenantId, items, total: items.length, limit: 25, offset: 0 });
    let body: any = pageData([]);
    if (path.endsWith("/me")) body = { user: { id: "owner-qa", name: "Dona QA", email: "qa@example.test" }, tenants: [{ id: tenantId, name: "Loja QA", role: "owner", permissions: rights }] };
    else if (path.endsWith("/commands")) {
      const input = request.postDataJSON(); commands.push(input);
      if (input.type === "creditLimit.set") body = { tenantId, entityType: "creditLimit", entity: { id: "lim-1", ...input.data } };
      else if (input.type === "card.settle") { cards = cards.map((row) => row.id === input.data.receivableId ? receivable(row.number, "settled") : row); body = { tenantId, entityType: "card", entity: cards.find((row) => row.id === input.data.receivableId) }; }
      else if (input.type === "payment.reverse") { payments = [{ ...pixPayment, version: 2, reversal: { reason: input.data.reason, at: "2026-12-12T13:00:00Z", by: "owner-qa", shiftId: null } }]; body = { tenantId, entityType: "payment", entity: payments[0] }; }
      else body = { tenantId, entityType: "sale", entity: { id: "sale-qa", number: 43, status: "delivered", customerId: customer.id, totalCents: 250000, agreementId: "agreement-card", financeStatus: "integrated", version: 1 } };
    }
    else if (path.endsWith("/overview")) body = { ...pageData([{ id: customer.id, customerId: customer.id, customerName: customer.name, outstandingCents: 50000, overdueCents: 0, paidCents: 200000 }]), accounts: [bank, cash], shifts: [{ id: "shift-qa", accountId: cash.id, status: "open", openedBy: "owner-qa", openedAt: new Date().toISOString(), openingBalanceCents: 0, version: 1 }], asOf: "2026-12-12" };
    else if (path.endsWith("/agreements")) body = { ...pageData(url.searchParams.get("status") === "settled" ? [] : [agreement]), asOf: "2026-12-12" };
    else if (path.endsWith("/card-receivables")) { const status = url.searchParams.get("status"); const items = cards.filter((row) => status === "all" || row.status === status); body = { ...pageData(items), asOf: "2026-12-12", months: items.map((row) => ({ month: row.due.slice(0, 7), count: 1, grossCents: row.grossCents, feeCents: row.feeCents, netCents: row.netCents })) }; }
    else if (path.endsWith("/card-fees")) body = pageData([{ id: "fee-qa", machine: "Maquininha QA", type: "credit", minInstallments: 2, maxInstallments: 12, feeBps: 800, firstDueDays: 30, active: true }]);
    else if (path.endsWith("/payments")) body = pageData(payments);
    else if (path.endsWith("/credit")) body = { tenantId, ...creditState };
    else if (path.endsWith("/installments")) body = { ...pageData([{ id: "i1", kind: "down_payment", number: 1, count: 1, due: "2026-12-01", amountCents: 200000, paidCents: 200000, balanceCents: 0, daysOverdue: 0 }, { id: "i2", kind: "installment", number: 1, count: 1, due: "2026-12-01", amountCents: 50000, paidCents: 0, balanceCents: 50000, daysOverdue: 12 }]), asOf: "2026-12-13" };
    else if (path.endsWith("/customers")) body = pageData([customer]);
    else if (path.endsWith("/products")) body = pageData([product]);
    await route.fulfill({ status: 200, headers, json: body });
  });
  return { commands, queries };
}
async function openFinance(page: Page) {
  await page.goto("/financeiro/");
  await expect(page.getByRole("heading", { name: "Financeiro", exact: true }).first()).toBeVisible();
}


async function crediario(page: Page) {
  await openFinance(page); await page.getByRole("tab", { name: "Crediário", exact: true }).click();
  await expect(page.getByRole("cell", { name: "12 dias" })).toBeVisible();
}
test("LATE-UI01 crediário mostra dias em atraso e lembrete pronto no WhatsApp, sem multa somada", async ({ page }) => {
  await connected(page); await crediario(page);
  const link = page.getByRole("link", { name: `Lembrar ${customer.name} no WhatsApp` });
  const href = await link.getAttribute("href");
  expect(href).toContain("https://wa.me/5511988887777?text=");
  expect(decodeURIComponent(href!.split("text=")[1])).toContain("saldo de R$\u00a0500,00 da Venda 42, que está em atraso há 12 dias");
  await expect(page.getByRole("cell", { name: "R$ 500,00" }).first()).toBeVisible();
});
test("BOOK-UI01 carnê lista entrada e parcelas com situação", async ({ page }) => {
  const api = await connected(page); await crediario(page);
  await page.getByRole("button", { name: "Carnê Venda 42" }).click();
  const table = page.getByRole("table", { name: "Parcelas do carnê" });
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(table).toContainText("Entrada"); await expect(table).toContainText("12 dias em atraso");
  expect(api.queries.some((row) => row.includes("/installments?") && row.includes("sourceId=sale-qa") && row.includes("status=all"))).toBe(true);
  await expect(page.getByRole("button", { name: "Imprimir carnê" })).toBeEnabled();
});
test("LIM-UI01 gestor define e remove o limite do cliente", async ({ page }) => {
  const api = await connected(page); await crediario(page);
  await page.getByRole("button", { name: `Limite de ${customer.name}` }).click();
  const dialog = page.getByRole("dialog", { name: `Limite de crédito de ${customer.name}` });
  await expect(dialog).toContainText("limite atual R$");
  await dialog.getByLabel("Novo limite (vazio = sem limite)").fill("1500,00");
  await dialog.getByRole("button", { name: "Salvar limite" }).click(); await expect(dialog).toBeHidden();
  expect(api.commands.at(-1)).toMatchObject({ type: "creditLimit.set", data: { customerId: customer.id, limitCents: 150000 } });
  await page.getByRole("button", { name: `Limite de ${customer.name}` }).click();
  await page.getByRole("dialog", { name: `Limite de crédito de ${customer.name}` }).getByRole("button", { name: "Salvar limite" }).click();
  await expect.poll(() => api.commands.at(-1).data.limitCents).toBe(null);
});
test("LIM-UI02 venda a prazo acima do limite avisa e só o gestor libera com allowOverLimit", async ({ page }) => {
  const api = await connected(page);
  await page.goto("/vendas/"); await page.getByRole("button", { name: "Nova venda", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nova venda", exact: true });
  await dialog.getByRole("combobox", { name: "Cliente", exact: true }).fill(customer.name); await dialog.getByRole("option", { name: customer.name }).click();
  await selectSaleProduct(dialog, product.name, 1);
  await expect(dialog.getByRole("status").filter({ hasText: "passa do limite" })).toBeVisible();
  await dialog.getByLabel("Liberar acima do limite").check();
  await dialog.getByRole("button", { name: "Concluir venda", exact: true }).click();
  await expect.poll(() => api.commands.length).toBe(1);
  expect(api.commands[0].data.terms).toMatchObject({ downPaymentCents: 0, installmentCount: 1, allowOverLimit: true });
  await page.unrouteAll(); await connected(page, all.filter((right) => right !== "finance.accounts.manage"));
  await page.goto("/vendas/"); await page.getByRole("button", { name: "Nova venda", exact: true }).click();
  const second = page.getByRole("dialog", { name: "Nova venda", exact: true });
  await second.getByRole("combobox", { name: "Cliente", exact: true }).fill(customer.name); await second.getByRole("option", { name: customer.name }).click();
  await selectSaleProduct(second, product.name, 1);
  await expect(second.getByRole("status").filter({ hasText: "passa do limite" })).toBeVisible();
  await expect(second.getByLabel("Liberar acima do limite")).toHaveCount(0);
});
