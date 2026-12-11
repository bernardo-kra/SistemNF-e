"use client";
import { useEffect, useState } from "react";
import { accessRequest, AccessError } from "@/lib/access-api";
import { useWorkspace } from "./workspace-session";
import styles from "./company-branding.module.css";

function GoogleMark() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.5z" /><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" /><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" /><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.5z" /></svg>;
}

/** Botão da tela de login. Só aparece quando o servidor tem o Google configurado. */
export function GoogleSignIn() {
  const [enabled, setEnabled] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    if (new URLSearchParams(window.location.search).get("google") === "recusado") setError("Esta conta Google não está vinculada a um acesso do Sistem. Entre com e-mail e senha e vincule o Google em Configurações.");
    accessRequest<{ google?: boolean }>("/api/v1/auth/providers", { signal: controller.signal }).then((data) => setEnabled(data.google === true)).catch(() => {});
    return () => controller.abort();
  }, []);
  if (!enabled && !error) return null;
  return <div style={{ display: "grid", gap: 10, marginTop: 16 }}>
    {error && <p role="alert" className="notice notice-warning">{error}</p>}
    {enabled && <button type="button" className="button button-secondary" disabled={busy} onClick={async () => {
      setBusy(true); setError("");
      try { const { url } = await accessRequest<{ url: string }>("/api/auth/sign-in/google", { method: "POST" }); window.location.assign(url); }
      catch (failure) { setBusy(false); setError(failure instanceof AccessError && failure.status === 429 ? failure.message : "Não foi possível abrir o login do Google."); }
    }}><GoogleMark />{busy ? "Abrindo o Google…" : "Entrar com Google"}</button>}
  </div>;
}

/** Vincular a conta Google ao usuário já logado, em Configurações. */
export function GoogleAccount() {
  const session = useWorkspace(), handleError = session.handleError;
  const [state, setState] = useState<{ available: boolean; linked: boolean } | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController(), result = new URLSearchParams(window.location.search).get("google");
    if (result === "vinculado") setNotice("Conta Google vinculada. Agora você pode usar “Entrar com Google”.");
    else if (result === "erro") setError("Não foi possível vincular. Essa conta Google pode já estar ligada a outro acesso.");
    accessRequest<{ available: boolean; linked: boolean }>("/api/v1/me/google", { signal: controller.signal }).then(setState).catch((failure) => { if (!controller.signal.aborted) handleError(failure); });
    return () => controller.abort();
  }, [handleError]);
  if (!state?.available) return null;
  return <section className={styles.section} aria-labelledby="google-account-title"><h2 id="google-account-title">Conta Google</h2>
    <p>{state.linked ? "Sua conta Google está vinculada. Use “Entrar com Google” na tela de login." : "Vincule sua conta Google para entrar sem digitar a senha. Só a conta Google que você escolher aqui terá acesso, e ela entra com as mesmas permissões deste usuário."}</p>
    {notice && <p role="status" className="notice">{notice}</p>}
    {error && <p role="alert" className="notice notice-warning">{error}</p>}
    {!state.linked && <button type="button" className="button button-secondary" disabled={busy} onClick={async () => {
      setBusy(true); setError("");
      try { const { url } = await accessRequest<{ url: string }>("/api/auth/link-google", { method: "POST" }); window.location.assign(url); }
      catch (failure) { setBusy(false); if (failure instanceof AccessError && failure.status === 401) session.handleError(failure); else setError("Não foi possível abrir o Google."); }
    }}><GoogleMark />{busy ? "Abrindo o Google…" : "Vincular conta Google"}</button>}
  </section>;
}
