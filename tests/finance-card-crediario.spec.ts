import { expect, test, type Page } from "@playwright/test";
import { selectSaleProduct } from "./helpers/product-choice";

// CARD-UI01–03, CRED-UI01, REV-UI01–02, FEE-UI01 e LOT-UI01 definidos antes das telas (12/12/2026). API controlada, sem dados reais.
const tenantId = "10000000-0000-4000-8000-000000000001";
const customer = { id: "10000000-0000-4000-8000-000000000010", name: "Cliente cartão QA", type: "Pessoa física", active: true, version: 1 };
const product = { id: "10000000-0000-4000-8000-000000000020", name: "Notebook QA", sku: "NOTE-QA", salePriceCents: 250000, costCents: 150000, active: true, serialized: false, unit: "UN", version: 1, stock: { physical: 2, reserved: 0, available: 2, version: 1 } };
const bank = { id: "10000000-0000-4000-8000-000000000030", name: "Banco QA", type: "bank", active: true, balanceCents: 0, version: 1 };
const cash = { id: "10000000-0000-4000-8000-000000000031", name: "Caixa QA", type: "cash", active: true, balanceCents: 10000, version: 1 };
const all = ["finance.cash.manage", "finance.accounts.manage", "customers.read", "customers.create", "products.read", "stock.read", "sales.read", "sales.create", "sales.deliver", "finance.read", "finance.agreements.create", "finance.receive", "finance.reverse"];
const agreement = { agreementId: "agreement-qa", sourceType: "sale", sourceId: "sale-qa", sourceLabel: "Venda 42", customerId: customer.id, customerName: customer.name, principalCents: 250000, paidCents: 200000, balanceCents: 50000, overdueCents: 0, nextDue: "2027-01-12", installmentCount: 1, status: "active", createdAt: "2026-12-12T12:00:00Z" };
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
      if (input.type === "card.settle") { cards = cards.map((row) => row.id === input.data.receivableId ? receivable(row.number, "settled") : row); body = { tenantId, entityType: "card", entity: cards.find((row) => row.id === input.data.receivableId) }; }
      else if (input.type === "payment.reverse") { payments = [{ ...pixPayment, version: 2, reversal: { reason: input.data.reason, at: "2026-12-12T13:00:00Z", by: "owner-qa", shiftId: null } }]; body = { tenantId, entityType: "payment", entity: payments[0] }; }
      else body = { tenantId, entityType: "sale", entity: { id: "sale-qa", number: 43, status: "delivered", customerId: customer.id, totalCents: 250000, agreementId: "agreement-card", financeStatus: "integrated", version: 1 } };
    }
    else if (path.endsWith("/overview")) body = { ...pageData([{ id: customer.id, customerId: customer.id, customerName: customer.name, outstandingCents: 50000, overdueCents: 0, paidCents: 200000 }]), accounts: [bank, cash], shifts: [{ id: "shift-qa", accountId: cash.id, status: "open", openedBy: "owner-qa", openedAt: new Date().toISOString(), openingBalanceCents: 0, version: 1 }], asOf: "2026-12-12" };
    else if (path.endsWith("/agreements")) body = { ...pageData(url.searchParams.get("status") === "settled" ? [] : [agreement]), asOf: "2026-12-12" };
    else if (path.endsWith("/card-receivables")) { const status = url.searchParams.get("status"); const items = cards.filter((row) => status === "all" || row.status === status); body = { ...pageData(items), asOf: "2026-12-12", months: items.map((row) => ({ month: row.due.slice(0, 7), count: 1, grossCents: row.grossCents, feeCents: row.feeCents, netCents: row.netCents })) }; }
    else if (path.endsWith("/card-fees")) body = pageData([{ id: "fee-qa", machine: "Maquininha QA", type: "credit", minInstallments: 2, maxInstallments: 12, feeBps: 800, firstDueDays: 30, active: true }]);
    else if (path.endsWith("/payments")) body = pageData(payments);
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

test("CARD-UI01 venda à vista no crédito 12x mostra a taxa e as parcelas e envia bruto e líquido", async ({ page }) => {
  const api = await connected(page);
  await page.goto("/vendas/"); await page.getByRole("button", { name: "Nova venda", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nova venda", exact: true });
  await dialog.getByRole("combobox", { name: "Cliente", exact: true }).fill(customer.name); await dialog.getByRole("option", { name: customer.name }).click();
  await selectSaleProduct(dialog, product.name, 1);
  await dialog.getByLabel("Condição de pagamento", { exact: true }).selectOption("cash");
  await dialog.getByLabel("Meio de pagamento", { exact: true }).selectOption("card");
  await dialog.getByLabel("Conta", { exact: true }).selectOption(bank.id);
  await dialog.getByLabel("Parcelas na maquininha", { exact: true }).fill("12");
  await dialog.getByLabel("Valor líquido da maquininha", { exact: true }).fill("2300,00");
  await dialog.getByLabel("Primeiro recebimento", { exact: true }).fill("2027-01-31");
  await dialog.getByLabel("Pagamento aprovado na maquininha", { exact: true }).check();
  await expect(dialog).toContainText("Taxa da maquininha: R$ 200,00 (8,00% do valor cobrado)");
  const schedule = dialog.getByRole("list", { name: "Recebíveis do cartão" });
  await expect(schedule.getByRole("listitem")).toHaveCount(12);
  await expect(schedule.getByRole("listitem").nth(1)).toContainText("2027-02-28");
  await dialog.getByRole("button", { name: "Concluir venda", exact: true }).click();
  await expect.poll(() => api.commands.length).toBe(1);
  expect(api.commands[0].type).toBe("sale.checkout");
  expect(api.commands[0].data.payment).toMatchObject({ method: "card", amountCents: 250000, accountId: bank.id, creditConfirmed: true, card: { type: "credit", installments: 12, grossCents: 250000, netCents: 230000, firstDue: "2027-01-31" } });
});

test("CARD-UI02 débito tem parcela única e líquido maior que o cobrado bloqueia a prévia", async ({ page }) => {
  await connected(page);
  await page.goto("/vendas/"); await page.getByRole("button", { name: "Nova venda", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nova venda", exact: true });
  await dialog.getByLabel("Condição de pagamento", { exact: true }).selectOption("cash");
  await dialog.getByLabel("Meio de pagamento", { exact: true }).selectOption("card");
  await dialog.getByLabel("Tipo do cartão", { exact: true }).selectOption("debit");
  await expect(dialog.getByLabel("Parcelas na maquininha", { exact: true })).toHaveCount(0);
  await dialog.getByLabel("Valor cobrado na maquininha", { exact: true }).fill("100,00");
  await dialog.getByLabel("Valor líquido da maquininha", { exact: true }).fill("150,00");
  await expect(dialog.getByRole("list", { name: "Recebíveis do cartão" })).toHaveCount(0);
});

test("CARD-UI03 aba Cartões a receber mostra o mês e marca a parcela como recebida após confirmação", async ({ page }) => {
  const api = await connected(page); await openFinance(page);
  await page.getByRole("tab", { name: "Cartões a receber", exact: true }).click();
  await expect(page.getByRole("table", { name: "Resumo por mês" })).toContainText("R$ 48,00");
  const rows = page.getByRole("table", { name: "Parcelas do cartão" }).getByRole("row");
  await expect(rows).toHaveCount(3);
  await rows.nth(1).getByRole("button", { name: "Marcar como recebido", exact: true }).click();
  expect(api.commands.length).toBe(0);
  await page.getByRole("dialog", { name: "Confirmar recebimento do cartão" }).getByRole("button", { name: "Confirmar recebimento", exact: true }).click();
  await expect.poll(() => api.commands.length).toBe(1);
  expect(api.commands[0]).toMatchObject({ type: "card.settle", data: { receivableId: receivable(1).id } });
  await expect(rows).toHaveCount(2);
});

test("CRED-UI01 aba Crediário lista a venda ativa e recebe somente aquela venda", async ({ page }) => {
  const api = await connected(page); await openFinance(page);
  await page.getByRole("tab", { name: "Crediário", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: "Venda 42" });
  await expect(row).toContainText("Ativa"); await expect(row).toContainText("R$ 500,00"); await expect(row).toContainText("12/01/2027");
  await page.getByLabel("Situação do crediário", { exact: true }).selectOption("settled");
  await expect(page.getByText("Nenhum crediário neste filtro.")).toBeVisible();
  expect(api.queries.some((query) => query.includes("/finance/agreements") && query.includes("status=settled"))).toBe(true);
  await page.getByLabel("Situação do crediário", { exact: true }).selectOption("active");
  await page.getByRole("button", { name: "Receber Venda 42", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Receber Venda 42" })).toContainText("Somente parcelas da Venda 42");
  await expect.poll(() => api.queries.some((query) => query.includes("/finance/installments") && query.includes("sourceType=sale") && query.includes("sourceId=sale-qa"))).toBe(true);
});

test("REV-UI01 extrato estorna recebimento com motivo e mostra a marca de estornado", async ({ page }) => {
  const api = await connected(page); await openFinance(page);
  await page.getByRole("button", { name: `Extrato de ${customer.name}`, exact: true }).click();
  await page.getByRole("button", { name: "Recebimentos", exact: true }).click();
  await page.getByRole("button", { name: "Estornar recebimento", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Estornar recebimento" });
  const confirm = dialog.getByRole("button", { name: "Confirmar estorno", exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Motivo do estorno", { exact: true }).fill("Pix lançado errado");
  await confirm.click();
  await expect.poll(() => api.commands.length).toBe(1);
  expect(api.commands[0]).toMatchObject({ type: "payment.reverse", data: { paymentId: pixPayment.id, reason: "Pix lançado errado" } });
  await expect(page.getByText("Pix lançado errado")).toBeVisible();
  await expect(page.getByRole("button", { name: "Estornar recebimento", exact: true })).toHaveCount(0);
});

test("REV-UI02 sem direito de estorno o botão não aparece", async ({ page }) => {
  await connected(page, all.filter((right) => right !== "finance.reverse")); await openFinance(page);
  await page.getByRole("button", { name: `Extrato de ${customer.name}`, exact: true }).click();
  await page.getByRole("button", { name: "Recebimentos", exact: true }).click();
  await expect(page.getByRole("button", { name: "Abrir recibo REC-QA", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Estornar recebimento", exact: true })).toHaveCount(0);
});

test("FEE-UI01 maquininha cadastrada preenche o líquido pela taxa da modalidade", async ({ page }) => {
  await connected(page);
  await page.goto("/vendas/"); await page.getByRole("button", { name: "Nova venda", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nova venda", exact: true });
  await dialog.getByRole("combobox", { name: "Cliente", exact: true }).fill(customer.name); await dialog.getByRole("option", { name: customer.name }).click();
  await selectSaleProduct(dialog, product.name, 1);
  await dialog.getByLabel("Condição de pagamento", { exact: true }).selectOption("cash");
  await dialog.getByLabel("Meio de pagamento", { exact: true }).selectOption("card");
  await dialog.getByLabel("Parcelas na maquininha", { exact: true }).fill("10");
  await dialog.getByLabel("Maquininha", { exact: true }).selectOption("Maquininha QA");
  await expect(dialog.getByLabel("Valor líquido da maquininha", { exact: true })).toHaveValue("2300,00");
  await expect(dialog).toContainText("Taxa da maquininha: R$ 200,00 (8,00% do valor cobrado)");
  await dialog.getByLabel("Parcelas na maquininha", { exact: true }).fill("1");
  await expect(dialog).toContainText("Sem taxa cadastrada para esta modalidade");
});

test("LOT-UI01 seleção de várias parcelas baixa em um único comando", async ({ page }) => {
  const api = await connected(page); await openFinance(page);
  await page.getByRole("tab", { name: "Cartões a receber", exact: true }).click();
  await page.getByLabel("Selecionar parcela 1/2 de Venda 43", { exact: true }).check();
  await page.getByLabel("Selecionar parcela 2/2 de Venda 43", { exact: true }).check();
  await page.getByRole("button", { name: "Marcar 2 selecionadas como recebidas", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Confirmar recebimento do cartão" })).toContainText("R$ 96,00");
  await page.getByRole("dialog", { name: "Confirmar recebimento do cartão" }).getByRole("button", { name: "Confirmar recebimento", exact: true }).click();
  await expect.poll(() => api.commands.length).toBe(1);
  expect(api.commands[0]).toMatchObject({ type: "card.settle", data: { receivableIds: [receivable(1).id, receivable(2).id] } });
});

test("ADJ-UI01 sangria do próprio caixa e transferência para o banco enviam o comando certo", async ({ page }) => {
  const api = await connected(page); await openFinance(page);
  await page.getByText("Contas e caixas", { exact: true }).click();
  await page.getByRole("button", { name: "Sangria de Caixa QA", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Sangria" });
  await dialog.getByLabel("Valor", { exact: true }).fill("60,00"); await dialog.getByLabel("Motivo", { exact: true }).fill("Cofre");
  await dialog.getByRole("button", { name: "Confirmar", exact: true }).click();
  await expect.poll(() => api.commands.length).toBe(1);
  expect(api.commands[0]).toMatchObject({ type: "cash.adjust", data: { accountId: cash.id, kind: "withdrawal", amountCents: 6000, reason: "Cofre" } });
  const transfer = page.getByRole("button", { name: "Transferir de Caixa QA", exact: true });
  if (!await transfer.isVisible()) await page.getByText("Contas e caixas", { exact: true }).click();
  await transfer.click();
  dialog = page.getByRole("dialog", { name: "Transferir entre contas" });
  await dialog.getByLabel("Conta de destino", { exact: true }).selectOption(bank.id);
  await dialog.getByLabel("Valor", { exact: true }).fill("40"); await dialog.getByLabel("Motivo", { exact: true }).fill("Depósito");
  await dialog.getByRole("button", { name: "Confirmar", exact: true }).click();
  await expect.poll(() => api.commands.length).toBe(2);
  expect(api.commands[1]).toMatchObject({ type: "account.transfer", data: { fromAccountId: cash.id, toAccountId: bank.id, amountCents: 4000, reason: "Depósito" } });
});

test("MIX-UI01 venda à vista dividida em Pix e cartão envia dois meios que somam o total", async ({ page }) => {
  const api = await connected(page);
  await page.goto("/vendas/"); await page.getByRole("button", { name: "Nova venda", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nova venda", exact: true });
  await dialog.getByRole("combobox", { name: "Cliente", exact: true }).fill(customer.name); await dialog.getByRole("option", { name: customer.name }).click();
  await selectSaleProduct(dialog, product.name, 1);
  await dialog.getByLabel("Condição de pagamento", { exact: true }).selectOption("cash");
  await dialog.getByLabel("Meio de pagamento", { exact: true }).selectOption("pix");
  await dialog.getByLabel("Conta", { exact: true }).selectOption(bank.id);
  await dialog.getByLabel("Referência", { exact: true }).fill("Pix QA"); await dialog.getByLabel("Crédito conferido manualmente", { exact: true }).check();
  await dialog.getByRole("button", { name: "Adicionar outro meio de pagamento", exact: true }).click();
  const second = dialog.getByRole("group", { name: "Meio de pagamento 2" });
  await second.getByLabel("Valor do meio 2", { exact: true }).fill("2000,00");
  await second.getByLabel("Meio de pagamento", { exact: true }).selectOption("card");
  await second.getByLabel("Conta", { exact: true }).selectOption(bank.id);
  await second.getByLabel("Valor líquido da maquininha", { exact: true }).fill("1900,00");
  await second.getByLabel("Pagamento aprovado na maquininha", { exact: true }).check();
  await expect(dialog).toContainText("Meio 1: R$ 500,00");
  await dialog.getByRole("button", { name: "Concluir venda", exact: true }).click();
  await expect.poll(() => api.commands.length).toBe(1);
  expect(api.commands[0].data.payment).toBeUndefined();
  expect(api.commands[0].data.payments).toMatchObject([{ method: "pix", amountCents: 50000, reference: "Pix QA" }, { method: "card", amountCents: 200000, card: { grossCents: 200000, netCents: 190000 } }]);
});
