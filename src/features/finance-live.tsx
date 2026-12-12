"use client";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Field, Modal } from "@/components/ui";
import { accessBase, accessDate, accessRequest, AccessError } from "@/lib/access-api";
import { money } from "@/lib/domain";
import { defaultCardFirstDue, planCardReceivables, planInstallments, type AgreementTerms, type CardPlan } from "../../shared/finance-planner.mjs";
import styles from "./access-control.module.css";
import op from "./operations-page.module.css";
import { AdjustDialog, CardReceivablesList, CrediarioList } from "./finance-tabs";
import { CashflowView, DreView, PayablesList } from "./finance-payables";

export type FinanceRow = Record<string, any>;
export type Overview = { tenantId: string; accounts: FinanceRow[]; shifts: FinanceRow[]; items: FinanceRow[]; total: number; limit: number; offset: number; asOf: string };
export const financeBase = (tenant: string) => `${accessBase(tenant)}/finance`;
export const liveDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
export function parseLiveMoney(raw: string): number {
  const value = raw.trim(); if (!/^\d+(?:[,.]\d{1,2})?$/.test(value)) throw new Error("Informe o valor com até duas casas decimais.");
  const [whole, fraction = ""] = value.split(/[,.]/), amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount)) throw new Error("Valor fora do limite suportado."); return amount;
}
const issueMessage = (error: unknown) => error instanceof Error ? error.message : "Não foi possível concluir a operação.";
export function financeTrap(event: React.KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex="0"]')].filter((node) => node.getClientRects().length);
  const first = controls[0], last = controls.at(-1); if (!first || !last) { event.preventDefault(); return; }
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}
export function useFinanceCommand(tenant: string, onUnauthorized: (error: unknown) => void) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const alive = useRef(true), inFlight = useRef(false), attempt = useRef<{ content: string; id: string } | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function run(type: string, data: FinanceRow, saved: (entity: FinanceRow) => void) {
    if (inFlight.current) return; inFlight.current = true; setBusy(true); setError("");
    try {
      const content = JSON.stringify({ type, data }); if (attempt.current?.content !== content) attempt.current = { content, id: crypto.randomUUID() };
      const result = await accessRequest<{ tenantId: string; entity: FinanceRow }>(`${accessBase(tenant)}/operations/commands`, { method: "POST", body: { requestId: attempt.current!.id, type, data } });
      if (alive.current) { if (result.tenantId !== tenant || !result.entity?.id) throw new AccessError(503); saved(result.entity); }
    } catch (failure) { if (alive.current) { if (failure instanceof AccessError && [401, 403].includes(failure.status)) onUnauthorized(failure); else setError(issueMessage(failure)); } }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
  }
  return { busy, error, setError, run };
}
export function useOverview(tenant: string, onUnauthorized: (error: unknown) => void) {
  const [data, setData] = useState<Overview | null>(null), [error, setError] = useState(""); const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void accessRequest<Overview>(`${financeBase(tenant)}/overview?limit=25`, { signal: controller.signal }).then((result) => { if (result.tenantId !== tenant) throw new AccessError(503); if (!controller.signal.aborted) { setData(result); setError(""); } }).catch((failure) => { if (!controller.signal.aborted) { if (failure instanceof AccessError && [401, 403].includes(failure.status)) onUnauthorized(failure); else setError(issueMessage(failure)); } });
    return () => controller.abort();
  }, [tenant, revision, onUnauthorized]);
  return { data, setData, error, refresh: () => setRevision((value) => value + 1) };
}
export type PaymentDraft = { method: string; accountId: string; reference: string; creditConfirmed: boolean; tendered: string; cardType?: "credit" | "debit"; installments?: number; gross?: string; net?: string; firstDue?: string; machine?: string };
export const emptyPayment = (): PaymentDraft => ({ method: "cash", accountId: "", reference: "", creditConfirmed: false, tendered: "" });
export const methodLabel = (method: string) => ({ cash: "Dinheiro", pix: "Pix", transfer: "Transferência", card: "Cartão" } as Record<string, string>)[method] ?? method;
export function cardInput(draft: PaymentDraft, amountCents: number) {
  const type = draft.cardType ?? "credit";
  return { type, installments: type === "debit" ? 1 : draft.installments ?? 1, grossCents: draft.gross ? parseLiveMoney(draft.gross) : amountCents, netCents: parseLiveMoney(draft.net ?? ""), firstDue: draft.firstDue || defaultCardFirstDue(type, liveDay()) };
}
export function cardPreview(draft: PaymentDraft, amountCents: number): { plan: CardPlan | null; error: string } {
  try { return { plan: planCardReceivables(cardInput(draft, amountCents), amountCents, liveDay()), error: "" }; } catch (failure) { return { plan: null, error: issueMessage(failure) }; }
}
export function feeRule(fees: FinanceRow[], machine: string | undefined, type: string, installments: number) {
  return machine ? fees.find((row) => row.machine === machine && row.type === type && installments >= row.minInstallments && installments <= row.maxInstallments) : undefined;
}
// Taxa cadastrada preenche líquido e primeiro recebimento; o operador ainda pode corrigir pelo comprovante.
export function applyFeeRule(draft: PaymentDraft, fees: FinanceRow[], amountCents: number): PaymentDraft {
  const type = draft.cardType ?? "credit", installments = type === "debit" ? 1 : draft.installments ?? 1, rule = feeRule(fees, draft.machine, type, installments);
  if (!rule) return draft;
  let gross = amountCents; try { if (draft.gross) gross = parseLiveMoney(draft.gross); } catch { return draft; }
  const net = gross - Math.round(gross * rule.feeBps / 10000);
  const [year, month, day] = liveDay().split("-").map(Number), first = new Date(Date.UTC(year, month - 1, day + rule.firstDueDays, 12)).toISOString().slice(0, 10);
  return { ...draft, net: (net / 100).toFixed(2).replace(".", ","), firstDue: first };
}
const percent = (part: number, whole: number) => whole ? `${(part / whole * 100).toFixed(2).replace(".", ",")}%` : "0%";
export function paymentData(draft: PaymentDraft, amountCents: number, overview: Overview | null, actorId: string) {
  const shift = overview?.shifts.find((row) => row.accountId === draft.accountId && row.openedBy === actorId && row.status === "open");
  return { amountCents, method: draft.method, accountId: draft.accountId, creditConfirmed: draft.creditConfirmed,
    ...(draft.method === "cash" ? { ...(shift ? { shiftId: shift.id } : {}), ...(draft.tendered ? { tenderedCents: parseLiveMoney(draft.tendered) } : {}) } : { reference: draft.reference }),
    ...(draft.method === "card" ? { card: cardInput(draft, amountCents) } : {}) };
}
export function PaymentFields({ tenant, actorId, rights, draft, onChange, overview, onOverview, onUnauthorized, amountCents }: { tenant: string; actorId: string; rights: string[]; draft: PaymentDraft; onChange: (draft: PaymentDraft) => void; overview: Overview | null; onOverview: () => void; onUnauthorized: (error: unknown) => void; amountCents: number }) {
  const [auxiliary, setAuxiliary] = useState<"account" | "shift" | null>(null), set = (key: keyof PaymentDraft, value: string | boolean) => onChange({ ...draft, [key]: value });
  const cash = draft.method === "cash", accounts = overview?.accounts.filter((row) => row.active && row.type === (cash ? "cash" : "bank")) ?? [];
  const shift = overview?.shifts.find((row) => row.accountId === draft.accountId && row.openedBy === actorId && row.status === "open");
  return <><Field label="Meio de pagamento"><select aria-label="Meio de pagamento" value={draft.method} onChange={(event) => onChange({ ...draft, method: event.target.value, accountId: "", creditConfirmed: false })}><option value="cash">Dinheiro</option><option value="pix">Pix</option><option value="transfer">Transferência</option><option value="card">Cartão (maquininha)</option></select></Field>
    <Field label="Conta"><select aria-label="Conta" required value={draft.accountId} onChange={(event) => set("accountId", event.target.value)}><option value="">Selecione</option>{accounts.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}</select></Field>
    {rights.includes("finance.accounts.manage") && <button type="button" className="button button-secondary" onClick={() => setAuxiliary("account")}>Cadastrar conta aqui</button>}
    {cash ? <><Field label="Valor entregue"><input inputMode="decimal" placeholder={money(amountCents)} value={draft.tendered} onChange={(event) => set("tendered", event.target.value)} /></Field><p>Troco: {(() => { try { return money(Math.max(0, (draft.tendered ? parseLiveMoney(draft.tendered) : amountCents) - amountCents)); } catch { return "Confira o valor"; } })()}</p>
      {!shift && <p className={styles.note}>Selecione um caixa e abra seu turno para receber em dinheiro.</p>}{rights.includes("finance.cash.manage") && !shift && <button type="button" className="button button-secondary" onClick={() => setAuxiliary("shift")}>Abrir caixa aqui</button>}</> : draft.method === "card" ? <CardFields tenant={tenant} draft={draft} onChange={onChange} amountCents={amountCents} /> : <><Field label="Referência"><input required maxLength={160} value={draft.reference} onChange={(event) => set("reference", event.target.value)} /></Field><label><input type="checkbox" required checked={draft.creditConfirmed} onChange={(event) => set("creditConfirmed", event.target.checked)} />Crédito conferido manualmente</label><p className={styles.note}>Conferência manual. Não há consulta automática ao banco.</p></>}
    {auxiliary && <FinanceSetup tenant={tenant} kind={auxiliary} overview={overview} selectedAccount={draft.accountId} onClose={() => setAuxiliary(null)} onSaved={(entity) => { if (auxiliary === "account") onChange({ ...draft, method: entity.type === "cash" ? "cash" : "pix", accountId: entity.id }); onOverview(); setAuxiliary(null); }} onUnauthorized={onUnauthorized} />}
  </>;
}
function CardFields({ tenant, draft, onChange, amountCents }: { tenant: string; draft: PaymentDraft; onChange: (draft: PaymentDraft) => void; amountCents: number }) {
  const type = draft.cardType ?? "credit", preview = cardPreview(draft, amountCents), plan = preview.plan;
  const [fees, setFees] = useState<FinanceRow[]>([]);
  useEffect(() => { const controller = new AbortController(); void accessRequest<{ tenantId: string; items: FinanceRow[] }>(`${financeBase(tenant)}/card-fees`, { signal: controller.signal }).then((result) => { if (result.tenantId === tenant && !controller.signal.aborted) setFees(result.items); }).catch(() => { /* sem taxas cadastradas: digitação manual */ }); return () => controller.abort(); }, [tenant]);
  const machines = [...new Set(fees.map((row) => row.machine))];
  const set = (patch: Partial<PaymentDraft>) => onChange(applyFeeRule({ ...draft, ...patch }, fees, amountCents));
  const rule = feeRule(fees, draft.machine, type, type === "debit" ? 1 : draft.installments ?? 1);
  return <>
    {machines.length > 0 && <Field label="Maquininha"><select aria-label="Maquininha" value={draft.machine ?? ""} onChange={(event) => set({ machine: event.target.value || undefined })}><option value="">Digitar líquido manualmente</option>{machines.map((name) => <option key={name} value={name}>{name}</option>)}</select></Field>}
    {draft.machine && !rule && <p className={styles.note}>Sem taxa cadastrada para esta modalidade. Informe o líquido da maquininha.</p>}
    <Field label="Tipo do cartão"><select aria-label="Tipo do cartão" value={type} onChange={(event) => set({ cardType: event.target.value as "credit" | "debit", installments: 1, firstDue: "" })}><option value="credit">Crédito</option><option value="debit">Débito</option></select></Field>
    {type === "credit" && <Field label="Parcelas na maquininha"><input type="number" min={1} max={24} required value={draft.installments ?? 1} onChange={(event) => set({ installments: Number(event.target.value) })} /></Field>}
    <Field label="Valor cobrado na maquininha"><input inputMode="decimal" placeholder={money(amountCents)} value={draft.gross ?? ""} onChange={(event) => set({ gross: event.target.value })} /></Field>
    <Field label="Valor líquido da maquininha"><input inputMode="decimal" required value={draft.net ?? ""} onChange={(event) => onChange({ ...draft, net: event.target.value })} /></Field>
    <Field label="Primeiro recebimento"><input type="date" value={draft.firstDue || defaultCardFirstDue(type, liveDay())} onChange={(event) => onChange({ ...draft, firstDue: event.target.value })} /></Field>
    <Field label="Autorização ou NSU"><input maxLength={160} value={draft.reference} onChange={(event) => onChange({ ...draft, reference: event.target.value })} /></Field>
    <label><input type="checkbox" required checked={draft.creditConfirmed} onChange={(event) => onChange({ ...draft, creditConfirmed: event.target.checked })} />Pagamento aprovado na maquininha</label>
    {plan ? <div><p><strong>Taxa da maquininha: {money(plan.feeCents)} ({percent(plan.feeCents, plan.grossCents)} do valor cobrado)</strong></p>
      <p className={styles.note}>O cliente fica quitado agora. O líquido de cada parcela entra na conta quando você marcar como recebido em Cartões a receber.</p>
      <ol aria-label="Recebíveis do cartão">{plan.rows.map((row) => <li key={row.number}>{row.number}/{row.count} · {row.due} · Bruto {money(row.grossCents)} · Taxa {money(row.feeCents)} · Líquido {money(row.netCents)}</li>)}</ol></div>
      : <p className={styles.note}>{draft.net ? preview.error : "Informe o valor líquido mostrado pela maquininha para calcular a taxa."}</p>}
  </>;
}
export function FinanceSetup({ tenant, kind, overview, selectedAccount, onClose, onSaved, onUnauthorized }: { tenant: string; kind: "account" | "shift"; overview: Overview | null; selectedAccount?: string; onClose: () => void; onSaved: (row: FinanceRow) => void; onUnauthorized: (error: unknown) => void }) {
  const command = useFinanceCommand(tenant, onUnauthorized), [name, setName] = useState(""), [type, setType] = useState("cash"), [accountId, setAccountId] = useState(selectedAccount ?? "");
  return createPortal(<Modal title={kind === "account" ? "Cadastrar conta" : "Abrir caixa"} onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (!command.busy) onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); void command.run(kind === "account" ? "account.create" : "shift.open", kind === "account" ? { name, type } : { accountId }, onSaved); }}><fieldset className={op.form} disabled={command.busy}>{command.error && <p role="alert">{command.error}</p>}
    {kind === "account" ? <><Field label="Nome da conta"><input required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} /></Field><Field label="Tipo da conta"><select aria-label="Tipo da conta" value={type} onChange={(event) => setType(event.target.value)}><option value="cash">Caixa físico</option><option value="bank">Banco</option></select></Field><p>Conta começa com saldo zero. Nenhum dinheiro será lançado pelo cadastro.</p></> : <><Field label="Conta"><select aria-label="Conta" required value={accountId} onChange={(event) => setAccountId(event.target.value)}><option value="">Selecione</option>{overview?.accounts.filter((row) => row.active && row.type === "cash").map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}</select></Field><p>A abertura registra seu turno e o saldo do sistema. Não é um recebimento.</p></>}
    <div className="form-actions"><button type="button" onClick={onClose} className="button button-secondary">Cancelar</button><button type="submit" className="button button-primary">{kind === "account" ? "Salvar conta" : "Confirmar abertura"}</button></div>
  </fieldset></form></Modal>, document.body);
}
export function ReceiptDialog({ payment, onClose }: { payment: FinanceRow; onClose: () => void }) {
  const receipt = payment.receipt;
  return <Modal title="Recibo de recebimento" onClose={onClose} onKeyDown={financeTrap}><div className={op.form}><strong>{receipt.companyName} · {receipt.code}</strong><p>{receipt.customerName}</p><strong>Recebido: {money(receipt.amountCents)}</strong><p>{accessDate(receipt.receivedAt)} · {receipt.receivedByName ?? receipt.receivedBy}</p><p>{methodLabel(receipt.method)}{receipt.card ? ` ${receipt.card.type === "debit" ? "débito" : `crédito ${receipt.card.installments}x`}` : ""} · {receipt.accountName}</p>{receipt.card && <p>Cobrado na maquininha {money(receipt.card.grossCents)} · Taxa {money(receipt.card.feeCents)} · Líquido {money(receipt.card.netCents)}</p>}<p>{receipt.reference}</p><ol>{receipt.allocations.map((row: FinanceRow) => <li key={row.installmentId}>{row.sourceLabel} · {row.due} · {money(row.amountCents)} · Restante da parcela: {money(row.remainingCents)}</li>)}</ol><p>Troco: {money(receipt.changeCents)}</p><strong>Saldo do cliente após este recebimento: {money(receipt.remainingCents)}</strong>{payment.reversal && <p role="status"><strong>Estornado</strong> em {accessDate(payment.reversal.at)}: {payment.reversal.reason}</p>}<small>Recibo interno. Não é documento fiscal.</small><button type="button" className="button button-secondary" onClick={onClose}>Fechar recibo</button></div></Modal>;
}
export function ReceiveEditor({ tenant, actorId, customer, source, rights, onClose, onSaved, onUnauthorized }: { tenant: string; actorId: string; customer: FinanceRow; source?: { type: "order" | "sale"; id: string; label: string }; rights: string[]; onClose: () => void; onSaved: (payment: FinanceRow) => void; onUnauthorized: (error: unknown) => void }) {
  const overview = useOverview(tenant, onUnauthorized), command = useFinanceCommand(tenant, onUnauthorized);
  const [rows, setRows] = useState<FinanceRow[] | null>(null), [value, setValue] = useState(""), [payment, setPayment] = useState(emptyPayment), [manual, setManual] = useState(false), [amounts, setAmounts] = useState<Record<string, string>>({});
  const [loadFailed, setLoadFailed] = useState(false), [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setRows(null); setLoadFailed(false);
    const query = new URLSearchParams({ customerId: customer.customerId, status: "open", limit: "100", ...(source ? { sourceType: source.type, sourceId: source.id } : {}) });
    const timer = setTimeout(() => { void accessRequest<{ tenantId: string; items: FinanceRow[]; total: number }>(`${financeBase(tenant)}/installments?${query}`, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      if (data.tenantId !== tenant || !Array.isArray(data.items)) throw new AccessError(503);
      if (source && (data.total !== data.items.length || data.items.some((row) => row.customerId !== customer.customerId || row.sourceType !== source.type || row.sourceId !== source.id || !Number.isSafeInteger(row.balanceCents) || row.balanceCents <= 0))) throw new AccessError(503);
      const outstanding = data.items.reduce((sum, row) => sum + row.balanceCents, 0);
      if (source && !Number.isSafeInteger(outstanding)) throw new AccessError(503);
      setRows(data.items); if (source) setValue((old) => old || (outstanding / 100).toFixed(2).replace(".", ","));
    }).catch((failure) => { if (!controller.signal.aborted) { setLoadFailed(true); if (failure instanceof AccessError && [401, 403].includes(failure.status)) onUnauthorized(failure); } }); }, 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [tenant, customer.customerId, source?.type, source?.id, onUnauthorized, reload]);
  let amount = 0; try { amount = parseLiveMoney(value); } catch { /* draft */ }
  let rest = amount, manualInvalid = false;
  const distribution: FinanceRow[] = (rows ?? []).map((row) => { let allocated = Math.min(rest, row.balanceCents); if (manual) { try { allocated = amounts[row.id] ? parseLiveMoney(amounts[row.id]) : 0; } catch { allocated = 0; manualInvalid = true; } } else rest -= allocated; return { ...row, allocated }; });
  const canSave = rows !== null && !manualInvalid && amount > 0 && distribution.reduce((sum, row) => sum + row.allocated, 0) === amount && distribution.every((row) => row.allocated <= row.balanceCents);
  return <Modal title={source ? `Receber ${source.label}` : `Receber de ${customer.customerName}`} wide onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { if (command.busy) event.preventDefault(); else onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => { event.preventDefault(); if (!canSave) return; try { void command.run("payment.receive", { customerId: customer.customerId, ...(source ? { sourceType: source.type, sourceId: source.id } : {}), ...paymentData(payment, parseLiveMoney(value), overview.data, actorId), ...(manual || source ? { allocations: distribution.filter((row) => row.allocated > 0).map((row) => ({ installmentId: row.id, amountCents: row.allocated })) } : {}) }, onSaved); } catch (failure) { command.setError(issueMessage(failure)); } }}><fieldset className={op.form} disabled={command.busy}>{(command.error || overview.error) && <p className={styles.error} role="alert">{command.error || overview.error}</p>}
    {source && <p>{customer.customerName} · Somente parcelas da {source.label}. {source.type === "order" ? "Receber não entrega o equipamento nem quita outras dívidas." : "Não quita outras dívidas do cliente."}</p>}
    {loadFailed && <div><p role="alert">Não foi possível carregar as parcelas. Nenhum recebimento foi registrado.</p><button type="button" className="button button-secondary" onClick={() => setReload((old) => old + 1)}>Tentar carregar parcelas novamente</button></div>}
    <Field label="Valor recebido"><input required inputMode="decimal" value={value} onChange={(event) => setValue(event.target.value)} /></Field><PaymentFields tenant={tenant} actorId={actorId} rights={rights} draft={payment} onChange={setPayment} overview={overview.data} onOverview={overview.refresh} onUnauthorized={onUnauthorized} amountCents={amount} />
    <p>Distribuição sugerida pelas parcelas mais antigas{source ? (source.type === "order" ? " desta OS" : " desta venda") : ""}. Um recebimento para o conjunto.</p>{!rows ? !loadFailed && <p>Carregando parcelas…</p> : !rows.length ? <p>Não há parcelas em aberto neste contexto.</p> : <ol>{distribution.filter((row) => row.allocated > 0).map((row) => <li key={row.id}>{row.sourceLabel} · {row.due}: {money(row.allocated)} · Restante {money(row.balanceCents - row.allocated)}</li>)}</ol>}
    <details><summary>Alterar distribuição</summary><label><input type="checkbox" checked={manual} onChange={(event) => { setManual(event.target.checked); if (event.target.checked) setAmounts(Object.fromEntries(distribution.map((row) => [row.id, (row.allocated / 100).toFixed(2).replace(".", ",")]))); }} />Escolher valores por parcela</label>{manual && rows?.map((row) => <Field key={row.id} label={`${row.sourceLabel} · ${row.due} · ${money(row.balanceCents)}`}><input inputMode="decimal" value={amounts[row.id] ?? ""} onChange={(event) => setAmounts((old) => ({ ...old, [row.id]: event.target.value }))} /></Field>)}{manualInvalid && <p role="alert">Confira os valores da distribuição manual.</p>}</details>
    <div className="form-actions"><button type="button" onClick={onClose} className="button button-secondary">Cancelar</button><button type="submit" className="button button-primary" disabled={!canSave || command.busy}>Confirmar recebimento</button></div>
  </fieldset></form></Modal>;
}
export function AgreementEditor({ tenant, source, onClose, onSaved, onUnauthorized }: { tenant: string; source: FinanceRow; onClose: () => void; onSaved: () => void; onUnauthorized: (error: unknown) => void }) {
  const command = useFinanceCommand(tenant, onUnauthorized), [down, setDown] = useState("0"), [due, setDue] = useState(liveDay), [count, setCount] = useState(1);
  const principal = source.sourceType === "sale" ? source.totalCents : source.laborCents;
  let plan: ReturnType<typeof planInstallments> = [], terms: AgreementTerms | null = null, error = "";
  try { terms = { downPaymentCents: parseLiveMoney(down), installmentCount: count, firstDue: due }; plan = planInstallments(principal, terms, liveDay()); } catch (failure) { error = issueMessage(failure); }
  return <Modal title="Combinar pagamento" onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { if (command.busy) event.preventDefault(); else onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => { event.preventDefault(); if (terms && !error) void command.run("agreement.create", { sourceType: source.sourceType, sourceId: source.id, sourceVersion: source.version, ...terms }, onSaved); }}><fieldset className={op.form} disabled={command.busy}><p>{source.customerName} · Total {money(principal)}</p>{command.error && <p role="alert">{command.error}</p>}<Field label="Entrada"><input inputMode="decimal" required value={down} onChange={(event) => setDown(event.target.value)} /></Field><Field label="Número de parcelas"><input type="number" min={0} max={36} required value={count} onChange={(event) => setCount(Number(event.target.value))} /></Field><Field label="Primeiro vencimento"><input type="date" required={count > 0} value={due} onChange={(event) => setDue(event.target.value)} /></Field><p>Esta confirmação cria cobranças. A entrada permanece pendente até o recebimento.</p>{error ? <p>{error}</p> : <ol>{plan.map((row, index) => <li key={index}>{row.kind === "down_payment" ? "Entrada" : `Parcela ${row.number}/${row.count}`} · {row.due} · {money(row.amountCents)}</li>)}</ol>}<div className="form-actions"><button type="button" onClick={onClose}>Cancelar</button><button type="submit" className="button button-primary" disabled={Boolean(error)}>Confirmar condições</button></div></fieldset></form></Modal>;
}
function CustomerStatement({ tenant, customer, rights = [], onClose, onUnauthorized }: { tenant: string; customer: FinanceRow; rights?: string[]; onClose: () => void; onUnauthorized: (error: unknown) => void }) {
  const [reversing, setReversing] = useState<FinanceRow | null>(null), [reloads, setReloads] = useState(0);
  const [data, setData] = useState<{ items: FinanceRow[]; total: number } | null>(null), [offset, setOffset] = useState(0), [error, setError] = useState(""), [tab, setTab] = useState("installments"), [receipt, setReceipt] = useState<FinanceRow | null>(null);
  useEffect(() => { const controller = new AbortController(); setData(null); setError(""); void accessRequest<{ tenantId: string; items: FinanceRow[]; total: number }>(`${financeBase(tenant)}/${tab}?customerId=${customer.customerId}&limit=25&offset=${offset}`, { signal: controller.signal }).then((result) => { if (result.tenantId !== tenant) throw new AccessError(503); if (!controller.signal.aborted) setData(result); }).catch((failure) => { if (!controller.signal.aborted) { if (failure instanceof AccessError && [401, 403].includes(failure.status)) onUnauthorized(failure); else setError(issueMessage(failure)); } }); return () => controller.abort(); }, [tenant, customer.customerId, offset, tab, onUnauthorized, reloads]);
  return <><Modal title={`Extrato de ${customer.customerName}`} onClose={onClose} onKeyDown={financeTrap}><div className={op.tabs}><button onClick={() => { setData(null); setTab("installments"); setOffset(0); }}>Parcelas</button><button onClick={() => { setData(null); setTab("payments"); setOffset(0); }}>Recebimentos</button></div>{error && <p role="alert">{error}</p>}{!data ? <p>Carregando…</p> : <><ol>{data.items.map((row) => <li key={row.id}>{tab === "installments" ? <><strong>{row.sourceLabel}</strong> · {row.due}<p>Original {money(row.amountCents)} · Recebido {money(row.paidCents)} · Aberto {money(row.balanceCents)}</p></> : <><strong>{accessDate(row.at ?? row.createdAt)} · {money(row.amountCents)}</strong><p>{row.receipt.accountName}</p><button onClick={() => setReceipt(row)}>Abrir recibo {row.receipt.code}</button>{row.reversal ? <p><strong>Estornado</strong> em {accessDate(row.reversal.at)}: {row.reversal.reason}</p> : rights.includes("finance.reverse") && <button onClick={() => setReversing(row)}>Estornar recebimento</button>}</>}</li>)}</ol>{!data.items.length && <p>Nenhum registro encontrado.</p>}<div className={styles.footer}><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 25))}>Anterior</button><button disabled={offset + 25 >= data.total} onClick={() => setOffset(offset + 25)}>Próxima</button></div></>}</Modal>{receipt && <ReceiptDialog payment={receipt} onClose={() => setReceipt(null)} />}{reversing && <ReverseDialog tenant={tenant} payment={reversing} onUnauthorized={onUnauthorized} onClose={() => setReversing(null)} onSaved={() => { setReversing(null); setData(null); setReloads((value) => value + 1); }} />}</>;
}
function ReverseDialog({ tenant, payment, onClose, onSaved, onUnauthorized }: { tenant: string; payment: FinanceRow; onClose: () => void; onSaved: () => void; onUnauthorized: (error: unknown) => void }) {
  const command = useFinanceCommand(tenant, onUnauthorized), [reason, setReason] = useState("");
  const effect = payment.method === "card" ? "Os recebíveis do cartão que ainda não caíram são cancelados." : payment.method === "cash" ? "O valor sai do seu caixa aberto." : `O valor sai da conta ${payment.receipt.accountName}.`;
  return createPortal(<Modal title="Estornar recebimento" onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (!command.busy) onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); void command.run("payment.reverse", { paymentId: payment.id, reason }, onSaved); }}><fieldset className={op.form} disabled={command.busy}>{command.error && <p role="alert">{command.error}</p>}
    <p>{payment.receipt.code} · {money(payment.amountCents)} · {methodLabel(payment.method)}</p><p>As parcelas pagas por este recebimento voltam a ficar em aberto. {effect} O recibo continua no histórico, marcado como estornado.</p>
    <Field label="Motivo do estorno"><input required minLength={3} maxLength={300} value={reason} onChange={(event) => setReason(event.target.value)} /></Field>
    <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancelar</button><button type="submit" className="button button-primary" disabled={reason.trim().length < 3}>Confirmar estorno</button></div>
  </fieldset></form></Modal>, document.body);
}
function CloseShift({ tenant, shift, onClose, onSaved, onUnauthorized }: { tenant: string; shift: FinanceRow; onClose: () => void; onSaved: () => void; onUnauthorized: (error: unknown) => void }) {
  const command = useFinanceCommand(tenant, onUnauthorized), [counted, setCounted] = useState("");
  return <Modal title="Fechar caixa" onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { if (command.busy) event.preventDefault(); else onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => { event.preventDefault(); try { void command.run("shift.close", { id: shift.id, version: shift.version, countedCents: parseLiveMoney(counted) }, onSaved); } catch (failure) { command.setError(issueMessage(failure)); } }}><fieldset className={op.form} disabled={command.busy}>{command.error && <p role="alert">{command.error}</p>}<Field label="Dinheiro contado"><input required inputMode="decimal" value={counted} onChange={(event) => setCounted(event.target.value)} /></Field><p>A diferença será preservada. Fechar não ajusta o saldo.</p><div className="form-actions"><button type="button" onClick={onClose}>Cancelar</button><button type="submit" className="button button-primary">Confirmar fechamento</button></div></fieldset></form></Modal>;
}
export function FinancePanel({ tenant, actorId, rights, onUnauthorized }: { tenant: string; actorId: string; rights: string[]; onUnauthorized: (error: unknown) => void }) {
  const [overview, setOverview] = useState<Overview | null>(null), [query, setQuery] = useState(""), [status, setStatus] = useState("open"), [offset, setOffset] = useState(0), [revision, setRevision] = useState(0), [error, setError] = useState("");
  const [receive, setReceive] = useState<FinanceRow | null>(null), [receipt, setReceipt] = useState<FinanceRow | null>(null), [statement, setStatement] = useState<FinanceRow | null>(null), [setup, setSetup] = useState<"account" | "shift" | null>(null), [closing, setClosing] = useState<FinanceRow | null>(null);
  const refresh = () => setRevision((value) => value + 1);
  const [view, setView] = useState<"customers" | "crediario" | "cards" | "payables" | "cashflow" | "dre">("customers");
  const [adjust, setAdjust] = useState<{ kind: "withdrawal" | "deposit" | "transfer"; account: FinanceRow } | null>(null);
  useEffect(() => { const controller = new AbortController(); const timer = setTimeout(() => { void accessRequest<Overview>(`${financeBase(tenant)}/overview?${new URLSearchParams({ q: query, status, limit: "25", offset: String(offset) })}`, { signal: controller.signal }).then((data) => { if (data.tenantId !== tenant) throw new AccessError(503); if (!controller.signal.aborted) { setOverview(data); setError(""); } }).catch((failure) => { if (!controller.signal.aborted) { if (failure instanceof AccessError && [401, 403].includes(failure.status)) onUnauthorized(failure); else setError(issueMessage(failure)); } }); }, 250); return () => { clearTimeout(timer); controller.abort(); }; }, [tenant, query, status, offset, revision, onUnauthorized]);
  return <section className={styles.panel}><div className={styles.panelHeader}><div><h2>Financeiro</h2><p>Receba por cliente e confira parcelas e contas sem refazer a venda.</p></div><div className={op.headerActions}>{rights.includes("finance.accounts.manage") && <button className="button button-secondary" onClick={() => setSetup("account")}>Cadastrar conta</button>}{rights.includes("finance.cash.manage") && <button className="button button-secondary" onClick={() => setSetup("shift")}>Abrir caixa</button>}</div></div>
    <div className={op.tabs} role="tablist" aria-label="Visões do financeiro">{([["customers", "Clientes"], ["crediario", "Crediário"], ["cards", "Cartões a receber"], ["payables", "Contas a pagar"], ["cashflow", "Fluxo de caixa"], ["dre", "Resultado do mês"]] as const).map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={view === key} aria-current={view === key ? "page" : undefined} onClick={() => setView(key)}>{label}</button>)}</div>
    {view === "payables" ? <PayablesList tenant={tenant} rights={rights} onUnauthorized={onUnauthorized} /> : view === "cashflow" ? <CashflowView tenant={tenant} onUnauthorized={onUnauthorized} /> : view === "dre" ? <DreView tenant={tenant} onUnauthorized={onUnauthorized} /> : view === "crediario" ? <CrediarioList tenant={tenant} actorId={actorId} rights={rights} onUnauthorized={onUnauthorized} /> : view === "cards" ? <CardReceivablesList tenant={tenant} rights={rights} onUnauthorized={onUnauthorized} /> : <>{error && <p className={styles.error} role="alert">{error}</p>}<div className={styles.filters}><Field label="Buscar cliente"><input value={query} maxLength={100} onChange={(event) => { setQuery(event.target.value); setOffset(0); }} /></Field><Field label="Situação financeira"><select aria-label="Situação financeira" value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0); }}><option value="all">Todos</option><option value="open">Com saldo aberto</option><option value="overdue">Em atraso</option></select></Field></div>
    {!overview ? <p className={styles.empty}>Carregando financeiro…</p> : <><div className={styles.tableWrap}><table className={styles.table}><thead><tr><th>Cliente</th><th>Em aberto</th><th>Vencido</th><th>Recebido</th><th>Ações</th></tr></thead><tbody>{overview.items.map((row) => <tr key={row.customerId}><td>{row.customerName}</td><td>{money(row.outstandingCents)}</td><td>{money(row.overdueCents)}</td><td>{money(row.paidCents)}</td><td><div className={op.actions}>{rights.includes("finance.receive") && row.outstandingCents > 0 && <button onClick={() => setReceive(row)}>Receber de {row.customerName}</button>}<button onClick={() => setStatement(row)}>Extrato de {row.customerName}</button></div></td></tr>)}</tbody></table></div>{!overview.items.length && <p className={styles.empty}>Nenhum compromisso encontrado neste filtro.</p>}<div className={styles.footer}><span>{overview.total} clientes</span><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 25))}>Anterior</button><button disabled={offset + 25 >= overview.total} onClick={() => setOffset(offset + 25)}>Próxima</button></div><details className={styles.dates}><summary>Contas e caixas</summary>{!overview.accounts.length && <p>Cadastre as contas reais da empresa. Nenhuma conta demonstrativa é criada.</p>}{overview.accounts.map((account) => <div key={account.id}><strong>{account.name} · {money(account.balanceCents)}</strong><div className={op.actions}>{account.type === "cash" && rights.includes("finance.cash.manage") && overview.shifts.some((shift) => shift.accountId === account.id && shift.openedBy === actorId) && <><button onClick={() => setAdjust({ kind: "withdrawal", account })}>Sangria de {account.name}</button><button onClick={() => setAdjust({ kind: "deposit", account })}>Suprimento de {account.name}</button></>}{rights.includes("finance.accounts.manage") && overview.accounts.length > 1 && <button onClick={() => setAdjust({ kind: "transfer", account })}>Transferir de {account.name}</button>}</div>{overview.shifts.filter((shift) => shift.accountId === account.id).map((shift) => <p key={shift.id}>Turno aberto: {accessDate(shift.openedAt)}{shift.openedBy === actorId && rights.includes("finance.cash.manage") && <button onClick={() => setClosing(shift)}>Fechar meu caixa</button>}</p>)}</div>)}</details></>}</>}
    {receive && <ReceiveEditor key={receive.customerId} tenant={tenant} actorId={actorId} rights={rights} customer={receive} onClose={() => setReceive(null)} onSaved={(payment) => { setReceive(null); setReceipt(payment); refresh(); }} onUnauthorized={onUnauthorized} />}
    {receipt && <ReceiptDialog payment={receipt} onClose={() => setReceipt(null)} />}{statement && <CustomerStatement tenant={tenant} customer={statement} rights={rights} onClose={() => setStatement(null)} onUnauthorized={onUnauthorized} />}
    {setup && <FinanceSetup tenant={tenant} kind={setup} overview={overview} onClose={() => setSetup(null)} onSaved={() => { setSetup(null); refresh(); }} onUnauthorized={onUnauthorized} />}
    {adjust && overview && <AdjustDialog tenant={tenant} kind={adjust.kind} account={adjust.account} accounts={overview.accounts} onClose={() => setAdjust(null)} onSaved={() => { setAdjust(null); refresh(); }} onUnauthorized={onUnauthorized} />}
    {closing && <CloseShift tenant={tenant} shift={closing} onClose={() => setClosing(null)} onSaved={() => { setClosing(null); refresh(); }} onUnauthorized={onUnauthorized} />}
  </section>;
}
