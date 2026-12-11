"use client";
import { useState } from "react";
import { KeyRound } from "lucide-react";
import { Field } from "@/components/ui";
import { accessRequest, AccessError } from "@/lib/access-api";
import { useWorkspace } from "./workspace-session";
import styles from "./company-branding.module.css";

/** Troca da própria senha. A senha nunca é guardada no navegador; o servidor grava somente o hash. */
export function ChangePassword() {
  const session = useWorkspace();
  const [current, setCurrent] = useState(""), [next, setNext] = useState(""), [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false), [error, setError] = useState(""), [done, setDone] = useState(false);
  const mismatch = confirm.length > 0 && next !== confirm;
  return <section className={styles.section} aria-labelledby="change-password-title"><h2 id="change-password-title">Minha senha</h2>
    <p>Use pelo menos 12 caracteres. Ao trocar, os outros aparelhos conectados à sua conta precisam entrar de novo.</p>
    <form className={styles.form} onSubmit={async (event) => {
      event.preventDefault(); if (saving) return; setError(""); setDone(false);
      if (next.length < 12) { setError("A nova senha precisa ter pelo menos 12 caracteres."); return; }
      if (next !== confirm) { setError("A confirmação não confere com a nova senha."); return; }
      setSaving(true);
      try {
        await accessRequest("/api/auth/change-password", { method: "POST", body: { currentPassword: current, newPassword: next } });
        setCurrent(""); setNext(""); setConfirm(""); setDone(true);
      } catch (failure) {
        if (failure instanceof AccessError && failure.status === 401) { session.handleError(failure); return; }
        setError(failure instanceof Error ? failure.message : "Não foi possível alterar a senha.");
      } finally { setSaving(false); }
    }}>
      <Field label="Senha atual"><input type="password" autoComplete="current-password" required maxLength={1024} value={current} onChange={(event) => setCurrent(event.target.value)} /></Field>
      <Field label="Nova senha"><input type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={next} onChange={(event) => setNext(event.target.value)} /></Field>
      <Field label="Confirmar nova senha"><input type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={confirm} aria-invalid={mismatch || undefined} onChange={(event) => setConfirm(event.target.value)} /></Field>
      {mismatch && <p className="notice notice-warning">A confirmação não confere com a nova senha.</p>}
      {error && <p role="alert" className="notice notice-warning">{error}</p>}
      {done && <p role="status" className="notice">Senha alterada. Use a nova senha no próximo acesso.</p>}
      <div><button className="button button-primary" type="submit" disabled={saving}><KeyRound size={15} />{saving ? "Salvando…" : "Alterar senha"}</button></div>
    </form>
  </section>;
}
