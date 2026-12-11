import { expect, test, type Page } from "@playwright/test";

// PW-UI: troca da própria senha em Configurações, com API simulada e dados genéricos.
const tenant = "10000000-0000-4000-8000-000000000001";
async function api(page: Page, result: { status: number; code?: string } = { status: 200 }) {
  const writes: any[] = [];
  await page.route("http://127.0.0.1:4000/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const headers = { "access-control-allow-origin": "http://127.0.0.1:3000", "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,PATCH,POST,OPTIONS" };
    if (request.method() === "OPTIONS") { await route.fulfill({ status: 204, headers }); return; }
    let status = 200, body: any = { tenantId: tenant, items: [], total: 0, limit: 25, offset: 0 };
    if (path.endsWith("/me")) body = { user: { id: "qa", name: "Pessoa QA", email: "qa@example.test" }, tenants: [{ id: tenant, name: "Loja QA", role: "owner", permissions: ["customers.read", "team.manage"] }] };
    else if (path.endsWith("/branding")) body = { tenantId: tenant, branding: { version: 0, backgroundOpacity: 10, logo: null, background: null, updatedAt: null, updatedBy: null } };
    else if (path === "/api/auth/change-password") { writes.push(request.postDataJSON()); status = result.status; body = status === 200 ? { success: true } : { error: { code: result.code, message: "x", requestId: "r" } }; }
    await route.fulfill({ status, headers, json: body }).catch(() => {});
  });
  return writes;
}

test("PW-UI-01 altera a senha com confirmação e limpa os campos", async ({ page }) => {
  const writes = await api(page);
  await page.goto("/configuracoes/");
  const section = page.getByRole("region", { name: "Minha senha" });
  await section.getByLabel("Senha atual").fill("Senha-antiga-QA-1");
  await section.getByLabel("Nova senha", { exact: true }).fill("Senha-nova-QA-2026");
  await section.getByLabel("Confirmar nova senha").fill("Senha-nova-QA-2026");
  await section.getByRole("button", { name: "Alterar senha" }).click();
  await expect(section.getByRole("status")).toHaveText(/Senha alterada/);
  expect(writes).toEqual([{ currentPassword: "Senha-antiga-QA-1", newPassword: "Senha-nova-QA-2026" }]);
  await expect(section.getByLabel("Senha atual")).toHaveValue("");
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain("Senha-nova-QA-2026");
});

test("PW-UI-02 confirmação diferente não envia; senha atual incorreta mostra erro", async ({ page }) => {
  const writes = await api(page, { status: 400, code: "INVALID_CURRENT_PASSWORD" });
  await page.goto("/configuracoes/");
  const section = page.getByRole("region", { name: "Minha senha" });
  await section.getByLabel("Senha atual").fill("Senha-errada-QA-1");
  await section.getByLabel("Nova senha", { exact: true }).fill("Senha-nova-QA-2026");
  await section.getByLabel("Confirmar nova senha").fill("Senha-outra-QA-2026");
  await section.getByRole("button", { name: "Alterar senha" }).click();
  await expect(section.getByRole("alert")).toHaveText(/confirmação não confere/);
  expect(writes).toHaveLength(0);
  await section.getByLabel("Confirmar nova senha").fill("Senha-nova-QA-2026");
  await section.getByRole("button", { name: "Alterar senha" }).click();
  await expect(section.getByRole("alert")).toHaveText("A senha atual não confere.");
  expect(writes).toHaveLength(1);
});
