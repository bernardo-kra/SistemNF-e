import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ORIGIN, PASSWORD, assertError, authHeaders, createFixture, login, type Fixture } from "./helpers.ts";

let fixture: Fixture;
before(async () => { fixture = await createFixture(); });
after(async () => { if (fixture) await fixture.close(); });

const NEW_PASSWORD = "Nova-senha-QA-2026!";

test("PW-01 troca a própria senha, grava hash, revoga outras sessões e mantém a atual", async () => {
  const app = await fixture.app();
  try {
    const user = await fixture.user();
    const { cookie } = await login(app, user);
    const other = await login(app, user, "127.0.0.2");
    const response = await app.instance.inject({ method: "POST", url: "/api/auth/change-password", headers: authHeaders(cookie),
      payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { success: true });
    assert.doesNotMatch(response.body, /token|password/i);
    const current = String(response.headers["set-cookie"] ?? "").split(";")[0] || cookie;
    assert.equal((await app.instance.inject({ method: "GET", url: "/api/v1/me", headers: authHeaders(current) })).statusCode, 200);
    assert.equal((await app.instance.inject({ method: "GET", url: "/api/v1/me", headers: authHeaders(other.cookie) })).statusCode, 401);
    const old = await app.instance.inject({ method: "POST", url: "/api/auth/sign-in/email", remoteAddress: "127.0.0.3", headers: { origin: ORIGIN },
      payload: { email: user.email, password: PASSWORD } });
    assert.equal(old.statusCode, 401);
    await login(app, { ...user, password: NEW_PASSWORD }, "127.0.0.4");
    const stored = await fixture.control.migrationPool.query<{ password: string }>(
      "SELECT a.password FROM account a JOIN \"user\" u ON u.id=a.\"userId\" WHERE u.email=$1 AND a.\"providerId\"='credential'", [user.email]);
    assert.equal(stored.rowCount, 1);
    assert.notEqual(stored.rows[0].password, NEW_PASSWORD);
    assert.ok(!stored.rows[0].password.includes(NEW_PASSWORD));
  } finally { await app.close(); }
});

test("PW-02 recusa senha atual incorreta, senha curta, igual à atual e pedido sem sessão ou de outra origem", async () => {
  const app = await fixture.app();
  try {
    const user = await fixture.user();
    const { cookie } = await login(app, user);
    const post = (payload: unknown, headers: Record<string, string> = authHeaders(cookie), remoteAddress = "127.0.0.1") =>
      app.instance.inject({ method: "POST", url: "/api/auth/change-password", headers, payload: payload as object, remoteAddress });
    assert.equal(assertError(await post({ currentPassword: "incorrect-QA-secret", newPassword: NEW_PASSWORD }), 400).code, "INVALID_CURRENT_PASSWORD");
    assert.equal(assertError(await post({ currentPassword: PASSWORD, newPassword: "curta" }, undefined, "127.0.1.1"), 400).code, "WEAK_PASSWORD");
    assert.equal(assertError(await post({ currentPassword: PASSWORD, newPassword: PASSWORD }, undefined, "127.0.1.2"), 400).code, "SAME_PASSWORD");
    assertError(await post({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, extra: 1 }, undefined, "127.0.1.3"), 400);
    assertError(await post({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { origin: ORIGIN }, "127.0.1.4"), 401);
    assertError(await post({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { cookie, origin: "https://outro.example" }, "127.0.1.5"), 403);
    await login(app, user, "127.0.1.6");
  } finally { await app.close(); }
});
