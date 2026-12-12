import { expect, test, type Page } from "@playwright/test";

// PAY-UI01–02, FLOW-UI01 e DRE-UI01 (Fase 2, 12/12/2026). API controlada, sem dados reais.
const tenantId = "10000000-0000-4000-8000-000000000001";
const bank = { id: "10000000-0000-4000-8000-000000000030", name: "Banco QA", type: "bank", active: true, balanceCents: 500000, version: 1 };
const purchase = { id: "10000000-0000-4000-8000-000000000070", status: "pending", document: { key: "NFE-QA", supplierId: "s", supplierName: "Distribuidora QA", number: "123", totalCents: 300000, items: [] } };
const rights = ["finance.read", "finance.payables.manage", "purchases.read", "customers.read"];
const installment = { id: "10000000-0000-4000-8000-000000000080", payableId: "p1", payee: "Imobiliária QA", category: "rent", description: "Aluguel", purchaseId: null, sourceLabel: null, number: 1, count: 3, due: "2027-01-05", amountCents: 150000, paidCents: 0, balanceCents: 150000, status: "open" };

async function connected(page: Page, granted = rights) {
  const commands: any[] = [], queries: string[] = [];
  await page.route("http://127.0.0.1:4000/**", async (route) => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const headers = { "access-control-allow-origin": "http://127.0.0.1:3000", "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,PATCH,OPTIONS" };
    if (request.method() === "OPTIONS") { await route.fulfill({ status: 204, headers }); return; }
    queries.push(`${request.method()} ${path}${url.search}`);
    const pageData = (items: any[]) => ({ tenantId, items, total: items.length, limit: 25, offset: 0 });
    let body: any = pageData([]);
    if (path.endsWith("/me")) body = { user: { id: "owner-qa", name: "Dona QA", email: "qa@example.test" }, tenants: [{ id: tenantId, name: "Loja QA", role: "owner", permissions: granted }] };
    else if (path.endsWith("/commands")) { const input = request.postDataJSON(); commands.push(input); body = { tenantId, entityType: "payable", entity: { id: "p-new", ...input.data } }; }
    else if (path.endsWith("/overview")) body = { ...pageData([]), accounts: [bank], shifts: [], asOf: "2026-12-12" };
    else if (path.endsWith("/payables")) body = { ...pageData([installment]), asOf: "2026-12-12" };
    else if (path.endsWith("/purchases")) body = pageData([purchase]);
    else if (path.endsWith("/cashflow")) {
      const from = url.searchParams.get("from")!;
      body = { tenantId, from, to: url.searchParams.get("to"), openingCents: 10000, overdue: { receivablesCents: 2500, payablesCents: 0 }, days: [
        { date: from, receivablesCents: 0, cardCents: 0, payablesCents: 0, balanceCents: 10000 },
        { date: "2099-01-02", receivablesCents: 0, cardCents: 4800, payablesCents: 0, balanceCents: 14800 },
        { date: "2099-01-03", receivablesCents: 0, cardCents: 0, payablesCents: 20000, balanceCents: -5200 }] };
    }
    else if (path.endsWith("/dre")) body = { tenantId, month: url.searchParams.get("month"), salesCents: 250000, servicesCents: 30000, costOfGoodsCents: 150000, cardFeesCents: 8000, expenses: { rent: 150000 }, expensesCents: 150000, resultCents: -28000, missingCostItems: 2 };
    await route.fulfill({ status: 200, headers, json: body });
  });
  return { commands, queries };
}
async function openTab(page: Page, tab: string) {
  await page.goto("/financeiro/");
  await expect(page.getByRole("heading", { name: "Financeiro", exact: true }).first()).toBeVisible();
  await page.getByRole("tab", { name: tab, exact: true }).click();
}

test("PAY-UI01 nova conta a partir da compra preenche fornecedor e total e envia 3 parcelas mensais", async ({ page }) => {
  const api = await connected(page);
  await openTab(page, "Contas a pagar");
  await page.getByRole("button", { name: "Nova conta a pagar", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nova conta a pagar" });
  await dialog.getByLabel("Compra vinculada").selectOption(purchase.id);
  await expect(dialog.getByLabel("Fornecedor ou favorecido")).toHaveValue("Distribuidora QA");
  await expect(dialog.getByLabel("Valor total")).toHaveValue("3000,00");
  await dialog.getByLabel("Parcelas (ou meses de repetição)").fill("3");
  await dialog.getByLabel("Primeiro vencimento").fill("2027-01-31");
  await expect(dialog.getByRole("list", { name: "Parcelas previstas" })).toContainText("28/02/2027");
  await dialog.getByRole("button", { name: "Salvar conta" }).click();
  await expect(dialog).toBeHidden();
  const sent = api.commands.find((row) => row.type === "payable.create");
  expect(sent.data).toEqual({ payee: "Distribuidora QA", category: "purchase", description: "Compra 123", purchaseId: purchase.id,
    installments: [{ amountCents: 100000, due: "2027-01-31" }, { amountCents: 100000, due: "2027-02-28" }, { amountCents: 100000, due: "2027-03-31" }] });
});

test("PAY-UI02 pagar parcela envia conta, valor e referência; sem direito o botão não aparece", async ({ page }) => {
  const api = await connected(page);
  await openTab(page, "Contas a pagar");
  await page.getByRole("button", { name: "Pagar Imobiliária QA 1/3" }).click();
  const dialog = page.getByRole("dialog", { name: "Pagar Imobiliária QA" });
  await dialog.getByLabel("Pagar com a conta").selectOption(bank.id);
  await dialog.getByLabel("Valor pago").fill("700,00");
  await dialog.getByLabel("Referência (boleto, Pix, recibo)").fill("Boleto 1");
  await dialog.getByRole("button", { name: "Confirmar pagamento" }).click();
  await expect(dialog).toBeHidden();
  expect(api.commands.find((row) => row.type === "payable.pay").data).toEqual({ installmentId: installment.id, amountCents: 70000, accountId: bank.id, reference: "Boleto 1" });
  await page.unrouteAll(); await connected(page, ["finance.read"]);
  await openTab(page, "Contas a pagar");
  await expect(page.getByRole("table", { name: "Contas a pagar" })).toContainText("Imobiliária QA");
  await expect(page.getByRole("button", { name: /^Pagar / })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Nova conta a pagar" })).toHaveCount(0);
});

test("FLOW-UI01 fluxo de caixa mostra só dias com movimento, atrasos e alerta de saldo negativo", async ({ page }) => {
  const api = await connected(page);
  await openTab(page, "Fluxo de caixa");
  const table = page.getByRole("table", { name: "Fluxo de caixa por dia" });
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(page.getByRole("status")).toContainText("Fica negativo em 03/01/2099");
  await expect(page.getByText("a receber R$")).toBeVisible();
  await page.getByLabel("Período do fluxo").selectOption("90");
  await expect.poll(() => new Set(api.queries.filter((row) => row.includes("/cashflow?"))).size).toBe(2);
});

test("DRE-UI01 resultado do mês lista vendas, custos, despesas por categoria e aviso de custo faltando", async ({ page }) => {
  await connected(page);
  await openTab(page, "Resultado do mês");
  const table = page.getByRole("table", { name: "Resultado do mês" });
  await expect(table).toContainText("Vendas"); await expect(table).toContainText("Aluguel");
  await expect(table.getByRole("row").last()).toContainText("Resultado do mês");
  await expect(table.getByRole("row").last()).toContainText("-R$ 280,00");
  await expect(page.getByText("2 itens vendidos sem custo cadastrado")).toBeVisible();
});
