import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ORIGIN, authHeaders, createFixture, login, type Fixture, type TestApp } from "./helpers.ts";

// GG: Google entra somente em conta já existente e vinculada pelo próprio usuário logado.
// O endpoint de token do Google é simulado; nenhuma chamada externa real.
let fixture: Fixture;
const realFetch = globalThis.fetch;
let googleProfile = { sub: "google-sub-1", email: "pessoa.google@example.test", name: "Pessoa Google" };
before(async () => {
  fixture = await createFixture();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const idToken = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: "https://accounts.google.com", aud: "qa-google-client", ...googleProfile, email_verified: true, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })}.c2ln`;
      return new Response(JSON.stringify({ access_token: "qa-access", id_token: idToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("https://") && !url.startsWith("https://127.0.0.1")) throw new Error(`Chamada externa inesperada: ${url}`);
    return realFetch(input, init);
  }) as typeof fetch;
});
after(async () => { globalThis.fetch = realFetch; if (fixture) await fixture.close(); });

const google = { clientId: "qa-google-client", clientSecret: "qa-google-secret" };
const cookieHeader = (setCookie: unknown) => (Array.isArray(setCookie) ? setCookie : setCookie ? [String(setCookie)] : []).map((value) => String(value).split(";")[0]).join("; ");
const merge = (...parts: string[]) => parts.filter(Boolean).join("; ");

async function start(app: TestApp, path: string, cookie = "", remoteAddress = "127.0.2.1") {
  const response = await app.instance.inject({ method: "POST", url: path, headers: cookie ? authHeaders(cookie) : { origin: ORIGIN }, remoteAddress });
  assert.equal(response.statusCode, 200, response.body);
  const url = new URL(response.json().url);
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("redirect_uri"), `${fixture.config.baseUrl}/api/auth/callback/google`);
  assert.equal(url.searchParams.get("client_id"), "qa-google-client");
  assert.doesNotMatch(response.body, /qa-google-secret/);
  return { state: url.searchParams.get("state")!, cookie: merge(cookie, cookieHeader(response.headers["set-cookie"])) };
}
async function callback(app: TestApp, state: string, cookie: string) {
  const response = await app.instance.inject({ method: "GET", url: `/api/auth/callback/google?code=qa-code&state=${encodeURIComponent(state)}`, headers: { cookie } });
  assert.equal(response.statusCode, 302, response.body);
  const location = new URL(String(response.headers.location));
  assert.equal(location.origin, ORIGIN);
  return { location, cookie: cookieHeader(response.headers["set-cookie"]) };
}

test("GG-01 sem credenciais do Google o recurso fica desligado", async () => {
  const app = await fixture.app();
  try {
    assert.deepEqual((await app.instance.inject({ method: "GET", url: "/api/v1/auth/providers" })).json(), { google: false });
    assert.equal((await app.instance.inject({ method: "POST", url: "/api/auth/sign-in/google", headers: { origin: ORIGIN } })).statusCode, 404);
  } finally { await app.close(); }
});

test("GG-02 Google não cria conta nem entra em conta não vinculada; vínculo explícito permite entrar", async () => {
  const app = await fixture.app({ google });
  try {
    assert.deepEqual((await app.instance.inject({ method: "GET", url: "/api/v1/auth/providers" })).json(), { google: true });
    const before = await fixture.control.migrationPool.query('SELECT count(*)::int AS n FROM "user"');
    // Sem vínculo: recusado e nenhuma conta criada.
    const first = await start(app, "/api/auth/sign-in/google");
    const refused = await callback(app, first.state, first.cookie);
    assert.equal(refused.location.pathname, "/entrar/");
    assert.equal((await app.instance.inject({ method: "GET", url: "/api/v1/me", headers: authHeaders(refused.cookie) })).statusCode, 401);
    assert.equal((await fixture.control.migrationPool.query('SELECT count(*)::int AS n FROM "user"')).rows[0].n, before.rows[0].n);
    // Vincular exige sessão.
    assert.equal((await app.instance.inject({ method: "POST", url: "/api/auth/link-google", headers: { origin: ORIGIN } })).statusCode, 401);
    // Usuário logado vincula sua conta Google (e-mail diferente do login é aceito).
    const user = await fixture.user();
    const { cookie } = await login(app, user);
    assert.deepEqual((await app.instance.inject({ method: "GET", url: "/api/v1/me/google", headers: authHeaders(cookie) })).json(), { available: true, linked: false });
    const link = await start(app, "/api/auth/link-google", cookie);
    const linked = await callback(app, link.state, link.cookie);
    assert.equal(linked.location.pathname, "/configuracoes/");
    assert.equal(linked.location.searchParams.get("google"), "vinculado");
    assert.deepEqual((await app.instance.inject({ method: "GET", url: "/api/v1/me/google", headers: authHeaders(cookie) })).json(), { available: true, linked: true });
    // Agora o Google entra exatamente nessa conta.
    const second = await start(app, "/api/auth/sign-in/google", "", "127.0.2.2");
    const signed = await callback(app, second.state, second.cookie);
    assert.equal(signed.location.pathname, "/");
    const me = await app.instance.inject({ method: "GET", url: "/api/v1/me", headers: authHeaders(signed.cookie) });
    assert.equal(me.statusCode, 200, me.body);
    assert.equal(me.json().user.id, user.id);
    assert.equal(me.json().user.email, user.email);
    // Outra pessoa não consegue tomar o mesmo Google.
    const other = await fixture.user();
    const otherSession = await login(app, other, "127.0.2.3");
    const steal = await start(app, "/api/auth/link-google", otherSession.cookie, "127.0.2.3");
    const stolen = await callback(app, steal.state, steal.cookie);
    assert.notEqual(stolen.location.searchParams.get("google"), "vinculado");
    assert.deepEqual((await app.instance.inject({ method: "GET", url: "/api/v1/me/google", headers: authHeaders(otherSession.cookie) })).json(), { available: true, linked: false });
  } finally { await app.close(); }
});

test("GG-03 callback com state inválido não cria sessão e só redireciona para a própria origem", async () => {
  const app = await fixture.app({ google });
  try {
    const result = await callback(app, "estado-falso", "");
    assert.equal(result.location.pathname, "/entrar/");
    assert.equal((await app.instance.inject({ method: "GET", url: "/api/v1/me", headers: authHeaders(result.cookie) })).statusCode, 401);
  } finally { await app.close(); }
});

test("GG-04 Google com o mesmo e-mail de uma conta existente não vincula nem entra sozinho", async () => {
  const app = await fixture.app({ google });
  try {
    const user = await fixture.user();
    await fixture.control.migrationPool.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [user.id]);
    googleProfile = { sub: "google-sub-same-email", email: user.email, name: "Mesmo e-mail" };
    const attempt = await start(app, "/api/auth/sign-in/google", "", "127.0.2.4");
    const refused = await callback(app, attempt.state, attempt.cookie);
    assert.equal(refused.location.pathname, "/entrar/");
    assert.equal((await app.instance.inject({ method: "GET", url: "/api/v1/me", headers: authHeaders(refused.cookie) })).statusCode, 401);
    const accounts = await fixture.control.migrationPool.query('SELECT count(*)::int AS n FROM account WHERE "userId"=$1 AND "providerId"=\'google\'', [user.id]);
    assert.equal(accounts.rows[0].n, 0);
  } finally { await app.close(); }
});
