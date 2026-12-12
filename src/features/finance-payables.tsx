"use client";
import { useEffect, useMemo, useState } from "react";
import { Field, Modal } from "@/components/ui";
import { accessBase, accessRequest, AccessError } from "@/lib/access-api";
import { money } from "@/lib/domain";
import { monthlyDates } from "../../shared/finance-planner.mjs";
import { financeBase, financeTrap, parseLiveMoney, useFinanceCommand, type FinanceRow } from "./finance-live";
import styles from "./access-control.module.css";
import op from "./operations-page.module.css";

type Unauthorized = (error: unknown) => void;
const issue = (error: unknown) => error instanceof Error ? error.message : "Não foi possível consultar os dados.";
const brDate = (day: string | null) => day ? day.split("-").reverse().join("/") : "—";
export const payableCategoryLabels: Record<string, string> = { purchase: "Compra de mercadoria", rent: "Aluguel", payroll: "Salários e pró-labore", taxes: "Impostos e taxas", utilities: "Água, luz, internet e telefone", services: "Serviços de terceiros", marketing: "Marketing", fees: "Tarifas bancárias", other: "Outras despesas" };
const statusLabels: Record<string, string> = { open: "A pagar", overdue: "Vencida", paid: "Paga" };
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());

function useFinanceGet<T extends { tenantId: string }>(tenant: string, path: string | null, revision: number, onUnauthorized: Unauthorized, base = financeBase(tenant)) {
  const [data, setData] = useState<T | null>(null), [error, setError] = useState("");
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const timer = setTimeout(() => { void accessRequest<T>(`${base}/${path}`, { signal: controller.signal }).then((result) => {
      if (result.tenantId !== tenant) throw new AccessError(503);
      if (!controller.signal.aborted) { setData(result); setError(""); }
    }).catch((failure) => { if (!controller.signal.aborted) { if (failure instanceof AccessError && [401, 403].includes(failure.status)) onUnauthorized(failure); else setError(issue(failure)); } }); }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [tenant, path, revision, onUnauthorized, base]);
  return { data, error };
}

/** Divide o total em N parcelas mensais; o resto dos centavos vai na primeira. */
export function splitPayable(totalCents: number, count: number, firstDue: string) {
  const base = Math.floor(totalCents / count), rest = totalCents - base * count;
  return monthlyDates(firstDue, count).map((due, index) => ({ amountCents: base + (index === 0 ? rest : 0), due }));
}

/** Contas a pagar: fornecedores, aluguel, salários e impostos, com parcelas e pagamento parcial. */
export function PayablesList({ tenant, rights, onUnauthorized }: { tenant: string; rights: string[]; onUnauthorized: Unauthorized }) {
  const [query, setQuery] = useState(""), [status, setStatus] = useState("open"), [offset, setOffset] = useState(0), [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState(false), [paying, setPaying] = useState<FinanceRow | null>(null);
  const { data, error } = useFinanceGet<{ tenantId: string; items: FinanceRow[]; total: number }>(tenant, `payables?${new URLSearchParams({ q: query, status, limit: "25", offset: String(offset) })}`, revision, onUnauthorized);
  const manage = rights.includes("finance.payables.manage"), refresh = () => setRevision((value) => value + 1);
  const pageBalance = data?.items.reduce((sum, row) => sum + row.balanceCents, 0) ?? 0;
  return <div>
    <div className={styles.panelHeader}><p>Contas da loja: fornecedores, aluguel, salários e impostos. O pagamento sai do saldo da conta escolhida.</p>
      {manage && <button type="button" className="button button-secondary" onClick={() => setCreating(true)}>Nova conta a pagar</button>}</div>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.filters}><Field label="Buscar fornecedor"><input value={query} maxLength={100} onChange={(event) => { setQuery(event.target.value); setOffset(0); }} /></Field>
      <Field label="Situação da conta"><select aria-label="Situação da conta" value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0); }}><option value="open">A pagar</option><option value="overdue">Vencidas</option><option value="paid">Pagas</option><option value="all">Todas</option></select></Field></div>
    {!data ? <p className={styles.empty}>Carregando contas a pagar…</p> : <>
      {status !== "paid" && data.items.length > 0 && <p><strong>Saldo a pagar nesta página: {money(pageBalance)}</strong></p>}
      <div className={styles.tableWrap}><table className={styles.table} aria-label="Contas a pagar"><thead><tr><th>Vencimento</th><th>Situação</th><th>Fornecedor</th><th>Categoria</th><th>Parcela</th><th>Valor</th><th>Pago</th><th>Saldo</th><th>Ações</th></tr></thead><tbody>
        {data.items.map((row) => <tr key={row.id}><td>{brDate(row.due)}</td><td>{statusLabels[row.status]}</td><td>{row.payee}{row.sourceLabel ? ` · ${row.sourceLabel}` : ""}{row.description ? <><br /><small>{row.description}</small></> : null}</td><td>{payableCategoryLabels[row.category] ?? row.category}</td><td>{row.number}/{row.count}</td><td>{money(row.amountCents)}</td><td>{money(row.paidCents)}</td><td>{money(row.balanceCents)}</td>
          <td>{manage && row.balanceCents > 0 && <button type="button" onClick={() => setPaying(row)}>Pagar {row.payee} {row.number}/{row.count}</button>}</td></tr>)}
      </tbody></table></div>
      {!data.items.length && <p className={styles.empty}>Nenhuma conta neste filtro.</p>}
      <div className={styles.footer}><span>{data.total} parcelas</span><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 25))}>Anterior</button><button disabled={offset + 25 >= data.total} onClick={() => setOffset(offset + 25)}>Próxima</button></div>
    </>}
    {creating && <PayableEditor tenant={tenant} rights={rights} onClose={() => setCreating(false)} onSaved={() => { setCreating(false); refresh(); }} onUnauthorized={onUnauthorized} />}
    {paying && <PayDialog tenant={tenant} installment={paying} onClose={() => setPaying(null)} onSaved={() => { setPaying(null); refresh(); }} onUnauthorized={onUnauthorized} />}
  </div>;
}

function PayableEditor({ tenant, rights, onClose, onSaved, onUnauthorized }: { tenant: string; rights: string[]; onClose: () => void; onSaved: () => void; onUnauthorized: Unauthorized }) {
  const command = useFinanceCommand(tenant, onUnauthorized);
  const [payee, setPayee] = useState(""), [category, setCategory] = useState("other"), [description, setDescription] = useState(""), [total, setTotal] = useState(""), [count, setCount] = useState(1), [firstDue, setFirstDue] = useState(today()), [purchaseId, setPurchaseId] = useState("");
  const purchases = useFinanceGet<{ tenantId: string; items: FinanceRow[] }>(tenant, rights.includes("purchases.read") ? "purchases?limit=20" : null, 0, onUnauthorized, `${accessBase(tenant)}/operations`);
  const plan = useMemo(() => { try { const cents = parseLiveMoney(total); return cents > 0 && count >= 1 && count <= 60 ? splitPayable(cents, count, firstDue) : null; } catch { return null; } }, [total, count, firstDue]);
  function pickPurchase(id: string) {
    setPurchaseId(id); const row = purchases.data?.items.find((item) => item.id === id); if (!row) return;
    setCategory("purchase"); setPayee(row.document?.supplierName ?? ""); setDescription(`Compra ${row.document?.number ?? ""}`.trim());
    const cents = row.document?.totalCents ?? row.document?.items?.reduce((sum: number, item: FinanceRow) => sum + item.quantity * item.costCents, 0);
    if (Number.isSafeInteger(cents) && cents > 0) setTotal((cents / 100).toFixed(2).replace(".", ","));
  }
  return <Modal title="Nova conta a pagar" onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { event.preventDefault(); if (!command.busy) onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => {
    event.preventDefault(); if (!plan) { command.setError("Confira o valor, as parcelas e o primeiro vencimento."); return; }
    void command.run("payable.create", { payee: payee.trim(), category, description: description.trim(), installments: plan, ...(purchaseId ? { purchaseId } : {}) }, onSaved);
  }}><fieldset className={op.form} disabled={command.busy}>{command.error && <p role="alert">{command.error}</p>}
    {!!purchases.data?.items.length && <Field label="Compra vinculada (opcional)"><select aria-label="Compra vinculada" value={purchaseId} onChange={(event) => pickPurchase(event.target.value)}><option value="">Nenhuma</option>{purchases.data.items.map((row) => <option key={row.id} value={row.id}>Compra {row.document?.number} · {row.document?.supplierName}</option>)}</select></Field>}
    <Field label="Fornecedor ou favorecido"><input required maxLength={160} value={payee} onChange={(event) => setPayee(event.target.value)} /></Field>
    <Field label="Categoria"><select aria-label="Categoria" value={category} onChange={(event) => setCategory(event.target.value)}>{Object.entries(payableCategoryLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
    <Field label="Descrição"><input maxLength={300} value={description} onChange={(event) => setDescription(event.target.value)} /></Field>
    <Field label="Valor total"><input required inputMode="decimal" value={total} onChange={(event) => setTotal(event.target.value)} /></Field>
    <Field label="Parcelas (ou meses de repetição)"><input type="number" min={1} max={60} value={count} onChange={(event) => setCount(Number(event.target.value))} /></Field>
    <Field label="Primeiro vencimento"><input type="date" required value={firstDue} onChange={(event) => setFirstDue(event.target.value)} /></Field>
    {plan && <ol aria-label="Parcelas previstas">{plan.slice(0, 12).map((row, index) => <li key={index}>{brDate(row.due)} · {money(row.amountCents)}</li>)}{plan.length > 12 && <li>… mais {plan.length - 12} parcelas</li>}</ol>}
    <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancelar</button><button type="submit" className="button button-primary">Salvar conta</button></div>
  </fieldset></form></Modal>;
}

function PayDialog({ tenant, installment, onClose, onSaved, onUnauthorized }: { tenant: string; installment: FinanceRow; onClose: () => void; onSaved: () => void; onUnauthorized: Unauthorized }) {
  const command = useFinanceCommand(tenant, onUnauthorized), [amount, setAmount] = useState((installment.balanceCents / 100).toFixed(2).replace(".", ",")), [accountId, setAccountId] = useState(""), [reference, setReference] = useState("");
  const overview = useFinanceGet<{ tenantId: string; accounts: FinanceRow[] }>(tenant, "overview?limit=1", 0, onUnauthorized);
  const accounts = overview.data?.accounts.filter((row) => row.active) ?? [];
  return <Modal title={`Pagar ${installment.payee}`} onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { event.preventDefault(); if (!command.busy) onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => {
    event.preventDefault(); let cents = 0; try { cents = parseLiveMoney(amount); } catch (failure) { command.setError(issue(failure)); return; }
    void command.run("payable.pay", { installmentId: installment.id, amountCents: cents, accountId, ...(reference.trim() ? { reference: reference.trim() } : {}) }, onSaved);
  }}><fieldset className={op.form} disabled={command.busy}>{(command.error || overview.error) && <p role="alert">{command.error || overview.error}</p>}
    <p>Parcela {installment.number}/{installment.count} · vence {brDate(installment.due)} · saldo {money(installment.balanceCents)}</p>
    <Field label="Pagar com a conta"><select aria-label="Pagar com a conta" required value={accountId} onChange={(event) => setAccountId(event.target.value)}><option value="">Selecione</option>{accounts.map((row) => <option key={row.id} value={row.id}>{row.name} · saldo {money(row.balanceCents)}</option>)}</select></Field>
    <p className={styles.note}>Pagamento em dinheiro sai do seu caixa aberto. A conta precisa ter saldo.</p>
    <Field label="Valor pago"><input required inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} /></Field>
    <Field label="Referência (boleto, Pix, recibo)"><input maxLength={160} value={reference} onChange={(event) => setReference(event.target.value)} /></Field>
    <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancelar</button><button type="submit" className="button button-primary">Confirmar pagamento</button></div>
  </fieldset></form></Modal>;
}

const addDaysTo = (day: string, days: number) => { const date = new Date(`${day}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); };
/** Fluxo de caixa previsto: saldo de hoje + crediário + cartões a receber − contas a pagar, dia a dia. */
export function CashflowView({ tenant, onUnauthorized }: { tenant: string; onUnauthorized: Unauthorized }) {
  const [from, setFrom] = useState(today()), [days, setDays] = useState(30), to = addDaysTo(from, days - 1);
  const { data, error } = useFinanceGet<{ tenantId: string; openingCents: number; overdue: { receivablesCents: number; payablesCents: number }; days: FinanceRow[] }>(tenant, `cashflow?${new URLSearchParams({ from, to })}`, 0, onUnauthorized);
  const moving = data?.days.filter((row) => row.receivablesCents || row.cardCents || row.payablesCents) ?? [];
  const lowest = data?.days.reduce<FinanceRow | null>((low, row) => !low || row.balanceCents < low.balanceCents ? row : low, null);
  return <div>
    <p>Previsão a partir do saldo atual das contas. Valores vencidos não entram nos dias e aparecem em separado.</p>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.filters}><Field label="A partir de"><input type="date" value={from} onChange={(event) => event.target.value && setFrom(event.target.value)} /></Field>
      <Field label="Período"><select aria-label="Período do fluxo" value={days} onChange={(event) => setDays(Number(event.target.value))}><option value={7}>7 dias</option><option value={30}>30 dias</option><option value={90}>90 dias</option><option value={180}>180 dias</option></select></Field></div>
    {!data ? <p className={styles.empty}>Carregando fluxo de caixa…</p> : <>
      <p><strong>Saldo atual: {money(data.openingCents)}</strong> · Saldo previsto em {brDate(to)}: <strong>{money(data.days.at(-1)?.balanceCents ?? data.openingCents)}</strong>{lowest && lowest.balanceCents < 0 && <> · <strong role="status">Fica negativo em {brDate(lowest.date)} ({money(lowest.balanceCents)})</strong></>}</p>
      {(data.overdue.receivablesCents > 0 || data.overdue.payablesCents > 0) && <p className={styles.note}>Em atraso, fora da previsão: a receber {money(data.overdue.receivablesCents)} · a pagar {money(data.overdue.payablesCents)}</p>}
      <div className={styles.tableWrap}><table className={styles.table} aria-label="Fluxo de caixa por dia"><thead><tr><th>Dia</th><th>Crediário</th><th>Cartões</th><th>Contas a pagar</th><th>Saldo previsto</th></tr></thead><tbody>
        {moving.map((row) => <tr key={row.date}><td>{brDate(row.date)}</td><td>{money(row.receivablesCents)}</td><td>{money(row.cardCents)}</td><td>{money(row.payablesCents)}</td><td><strong>{money(row.balanceCents)}</strong></td></tr>)}
      </tbody></table></div>
      {!moving.length && <p className={styles.empty}>Nada previsto para entrar ou sair neste período.</p>}
    </>}
  </div>;
}

/** DRE simples do mês: o que a loja vendeu, quanto custou e quanto sobrou. */
export function DreView({ tenant, onUnauthorized }: { tenant: string; onUnauthorized: Unauthorized }) {
  const [month, setMonth] = useState(today().slice(0, 7));
  const { data, error } = useFinanceGet<{ tenantId: string } & FinanceRow>(tenant, `dre?month=${month}`, 0, onUnauthorized);
  const line = (label: string, value: number, sign = "") => <tr key={label}><td>{label}</td><td>{sign}{money(value)}</td></tr>;
  return <div>
    <p>Resultado simples por competência: vendas e serviços do mês menos o custo das mercadorias, as taxas de cartão e as despesas pagas no mês. Não substitui a contabilidade.</p>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.filters}><Field label="Mês do resultado"><input type="month" value={month} onChange={(event) => event.target.value && setMonth(event.target.value)} /></Field></div>
    {!data ? <p className={styles.empty}>Carregando resultado…</p> : <>
      <div className={styles.tableWrap}><table className={styles.table} aria-label="Resultado do mês"><tbody>
        {line("Vendas", data.salesCents)}{line("Serviços (OS)", data.servicesCents)}
        {line("Custo das mercadorias vendidas", data.costOfGoodsCents, "− ")}{line("Taxas de cartão", data.cardFeesCents, "− ")}
        {Object.entries(data.expenses as Record<string, number>).map(([key, value]) => line(payableCategoryLabels[key] ?? key, value, "− "))}
        <tr><td><strong>Resultado do mês</strong></td><td><strong>{money(data.resultCents)}</strong></td></tr>
      </tbody></table></div>
      {data.missingCostItems > 0 && <p className={styles.note}>{data.missingCostItems} itens vendidos sem custo cadastrado no produto. O custo real pode ser maior.</p>}
    </>}
  </div>;
}
