import { expect, test, type Page } from "@playwright/test";

// GG-UI: botões do Google com API simulada; nenhuma chamada real ao Google.
const tenant = "10000000-0000-4000-8000-000000000001";
async function api(page: Page, options: { google: boolean; logged: boolean; linked?: boolean }) {
  const calls: string[] = [];
  await page.route("https://accounts.google.com/**", (route) => route.fulfill({ status: 200, body: "google-simulado" }));
  await page.route("http://127.0.0.1:4000/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const headers = { "access-control-allow-origin": "http://127.0.0.1:3000", "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,PATCH,POST,OPTIONS" };
    if (request.method() === "OPTIONS") { await route.fulfill({ status: 204, headers }); return; }
    calls.push(`${request.method()} ${path}`);
    let status = 200, body: any = { tenantId: tenant, items: [], total: 0, limit: 25, offset: 0 };
    if (path === "/api/v1/me") { if (!options.logged) { status = 401; body = { error: { code: "UNAUTHENTICATED" } }; } else body = { user: { id: "qa", name: "Pessoa QA", email: "qa@example.test" }, tenants: [{ id: tenant, name: "Loja QA", role: "owner", permissions: ["customers.read", "team.manage"] }] }; }
    else if (path === "/api/v1/auth/providers") body = { google: options.google };
    else if (path === "/api/v1/me/google") body = { available: options.google, linked: options.linked === true };
    else if (path === "/api/auth/sign-in/google" || path === "/api/auth/link-google") body = { url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=qa" };
    else if (path.endsWith("/branding")) body = { tenantId: tenant, branding: { version: 0, backgroundOpacity: 10, logo: null, background: null, updatedAt: null, updatedBy: null } };
    await route.fulfill({ status, headers, json: body }).catch(() => {});
  });
  return calls;
}

test("GG-UI-01 login mostra Entrar com Google só quando configurado e abre o Google", async ({ page }) => {
  await api(page, { google: false, logged: false });
  await page.goto("/entrar/");
  await expect(page.getByLabel("E-mail")).toBeVisible();
  await expect(page.getByRole("button", { name: "Entrar com Google" })).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  const calls = await api(page, { google: true, logged: false });
  await page.goto("/entrar/");
  await page.getByRole("button", { name: "Entrar com Google" }).click();
  await page.waitForURL(/accounts\.google\.com/);
  expect(calls).toContain("POST /api/auth/sign-in/google");
});

test("GG-UI-02 Google recusado explica como vincular", async ({ page }) => {
  await api(page, { google: true, logged: false });
  await page.goto("/entrar/?google=recusado");
  await expect(page.getByRole("alert").filter({ hasText: "não está vinculada" })).toBeVisible();
});

test("GG-UI-03 Configurações vincula a conta Google e mostra o estado", async ({ page }) => {
  const calls = await api(page, { google: true, logged: true });
  await page.goto("/configuracoes/");
  const section = page.getByRole("region", { name: "Conta Google" });
  await section.getByRole("button", { name: "Vincular conta Google" }).click();
  await page.waitForURL(/accounts\.google\.com/);
  expect(calls).toContain("POST /api/auth/link-google");
  expect(calls.filter((call) => call === "GET /api/v1/me/google").length).toBeLessThan(3);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await api(page, { google: true, logged: true, linked: true });
  await page.goto("/configuracoes/?google=vinculado");
  const linked = page.getByRole("region", { name: "Conta Google" });
  await expect(linked.getByRole("status")).toHaveText(/vinculada/);
  await expect(linked.getByRole("button", { name: "Vincular conta Google" })).toHaveCount(0);
});
