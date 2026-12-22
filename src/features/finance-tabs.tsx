"use client";
import { useEffect, useState } from "react";
import { Field } from "@/components/ui";
import { accessDate, accessRequest, AccessError } from "@/lib/access-api";
import { money } from "@/lib/domain";
import { Modal } from "@/components/ui";
import { financeBase, financeTrap, parseLiveMoney, ReceiptDialog, ReceiveEditor, useFinanceCommand, type FinanceRow } from "./finance-live";
import styles from "./access-control.module.css";
import op from "./operations-page.module.css";

type Page = { tenantId: string; items: FinanceRow[]; total: number; months?: FinanceRow[] };
const issue = (error: unknown) => error instanceof Error ? error.message : "Não foi possível consultar os dados.";
const brDate = (day: string | null) => day ? day.split("-").reverse().join("/") : "—";
const monthName = (month: string) => new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-15T12:00:00Z`));
const agreementStatus: Record<string, string> = { active: "Ativa", overdue: "Em atraso", settled: "Quitada" };

function usePage(tenant: string, path: string, revision: number, onUnauthorized: (error: unknown) => void) {
  const [data, setData] = useState<Page | null>(null), [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => { void accessRequest<Page>(`${financeBase(tenant)}/${path}`, { signal: controller.signal }).then((result) => {
      if (result.tenantId !== tenant) throw new AccessError(503);
      if (!controller.signal.aborted) { setData(result); setError(""); }
    }).catch((failure) => { if (!controller.signal.aborted) { if (failure instanceof AccessError && [401, 403].includes(failure.status)) onUnauthorized(failure); else setError(issue(failure)); } }); }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [tenant, path, revision, onUnauthorized]);
  return { data, error };
}

function Pager({ total, offset, onOffset, noun }: { total: number; offset: number; onOffset: (value: number) => void; noun: string }) {
  return <div className={styles.footer}><span>{total} {noun}</span><button disabled={!offset} onClick={() => onOffset(Math.max(0, offset - 25))}>Anterior</button><button disabled={offset + 25 >= total} onClick={() => onOffset(offset + 25)}>Próxima</button></div>;
}

/** Crediário/fiado: cada venda ou OS combinada fica ativa até o saldo chegar a zero. */
export function CrediarioList({ tenant, actorId, rights, onUnauthorized }: { tenant: string; actorId: string; rights: string[]; onUnauthorized: (error: unknown) => void }) {
  const [query, setQuery] = useState(""), [status, setStatus] = useState("active"), [offset, setOffset] = useState(0), [revision, setRevision] = useState(0);
  const [receive, setReceive] = useState<FinanceRow | null>(null), [receipt, setReceipt] = useState<FinanceRow | null>(null), [booklet, setBooklet] = useState<FinanceRow | null>(null), [limit, setLimit] = useState<FinanceRow | null>(null);
  const { data, error } = usePage(tenant, `agreements?${new URLSearchParams({ q: query, status, limit: "25", offset: String(offset) })}`, revision, onUnauthorized);
  const totals = data?.items.reduce((sum, row) => ({ balance: sum.balance + row.balanceCents, overdue: sum.overdue + row.overdueCents }), { balance: 0, overdue: 0 });
  return <div>
    <p>Vendas e OS com entrada, fiado ou parcelas. Ficam ativas até o último pagamento.</p>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.filters}><Field label="Buscar cliente no crediário"><input value={query} maxLength={100} onChange={(event) => { setQuery(event.target.value); setOffset(0); }} /></Field>
      <Field label="Situação do crediário"><select aria-label="Situação do crediário" value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0); }}><option value="active">Ativas</option><option value="overdue">Em atraso</option><option value="settled">Quitadas</option><option value="all">Todas</option></select></Field></div>
    {!data ? <p className={styles.empty}>Carregando crediário…</p> : <>
      {status !== "settled" && totals && data.items.length > 0 && <p><strong>Saldo nesta página: {money(totals.balance)}</strong> · Em atraso: {money(totals.overdue)}</p>}
      <div className={styles.tableWrap}><table className={styles.table}><thead><tr><th>Situação</th><th>Cliente</th><th>Origem</th><th>Total</th><th>Recebido</th><th>Saldo</th><th>Próximo vencimento</th><th>Atraso</th><th>Ações</th></tr></thead><tbody>
        {data.items.map((row) => <tr key={row.agreementId}><td>{agreementStatus[row.status]}</td><td>{row.customerName}</td><td>{row.sourceLabel}</td><td>{money(row.principalCents)}</td><td>{money(row.paidCents)}</td><td>{money(row.balanceCents)}</td><td>{brDate(row.nextDue)}</td><td>{row.daysOverdue > 0 ? `${row.daysOverdue} dias` : "—"}</td>
          <td><div className={op.actions}>{rights.includes("finance.receive") && row.balanceCents > 0 && <button onClick={() => setReceive(row)}>Receber {row.sourceLabel}</button>}
            <button onClick={() => setBooklet(row)}>Carnê {row.sourceLabel}</button>
            {row.balanceCents > 0 && whatsappLink(row) && <a className="button button-secondary" href={whatsappLink(row)!} target="_blank" rel="noopener noreferrer">Lembrar {row.customerName} no WhatsApp</a>}
            {rights.includes("finance.accounts.manage") && <button onClick={() => setLimit(row)}>Limite de {row.customerName}</button>}</div></td></tr>)}
      </tbody></table></div>
      {!data.items.length && <p className={styles.empty}>Nenhum crediário neste filtro.</p>}
      <Pager total={data.total} offset={offset} onOffset={setOffset} noun="registros" />
    </>}
    {receive && <ReceiveEditor key={receive.agreementId} tenant={tenant} actorId={actorId} rights={rights} customer={{ customerId: receive.customerId, customerName: receive.customerName }} source={{ type: receive.sourceType, id: receive.sourceId, label: receive.sourceLabel }}
      onClose={() => setReceive(null)} onSaved={(payment) => { setReceive(null); setReceipt(payment); setRevision((value) => value + 1); }} onUnauthorized={onUnauthorized} />}
    {receipt && <ReceiptDialog payment={receipt} onClose={() => setReceipt(null)} />}
    {booklet && <Booklet tenant={tenant} agreement={booklet} onClose={() => setBooklet(null)} onUnauthorized={onUnauthorized} />}
    {limit && <CreditLimitDialog tenant={tenant} customer={limit} onClose={() => setLimit(null)} onSaved={() => { setLimit(null); setRevision((value) => value + 1); }} onUnauthorized={onUnauthorized} />}
  </div>;
}

/** Link wa.me com a mensagem pronta; o envio é feito pela pessoa no próprio WhatsApp (sem API paga). */
export function whatsappLink(row: FinanceRow): string | null {
  let digits = String(row.customerPhone ?? "").replace(/\D/g, "");
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  if (digits.length < 12 || digits.length > 13) return null;
  const late = row.daysOverdue > 0 ? `, que está em atraso há ${row.daysOverdue} dias` : row.nextDue ? `, com próximo vencimento em ${brDate(row.nextDue)}` : "";
  const text = `Olá, ${row.customerName}! Passando para lembrar do saldo de ${money(row.balanceCents)} da ${row.sourceLabel}${late}. Qualquer dúvida, estou à disposição.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
/** Carnê: uma lâmina por parcela com vencimento e valor, para imprimir e entregar ao cliente. */
function Booklet({ tenant, agreement, onClose, onUnauthorized }: { tenant: string; agreement: FinanceRow; onClose: () => void; onUnauthorized: (error: unknown) => void }) {
  const { data, error } = usePage(tenant, `installments?${new URLSearchParams({ sourceType: agreement.sourceType, sourceId: agreement.sourceId, status: "all", limit: "100" })}`, 0, onUnauthorized);
  const rows = data?.items ?? [];
  function print() {
    const slips = rows.map((row) => `<section><h2>${escapeHtml(agreement.sourceLabel)} · ${row.kind === "down_payment" ? "Entrada" : `Parcela ${row.number}/${row.count}`}</h2><p>Cliente: ${escapeHtml(agreement.customerName)}</p><p>Vencimento: <strong>${brDate(row.due)}</strong></p><p>Valor: <strong>${escapeHtml(money(row.amountCents))}</strong>${row.paidCents ? ` · pago ${escapeHtml(money(row.paidCents))}` : ""}</p><p>Recebido por: ____________________ Data: ___/___/______</p></section>`).join("");
    const win = window.open("", "_blank", "width=800,height=900"); if (!win) return;
    win.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Carnê ${escapeHtml(agreement.sourceLabel)}</title><style>body{font-family:sans-serif;margin:16px}section{border:1px dashed #555;padding:12px;margin-bottom:12px;break-inside:avoid}h2{font-size:16px;margin:0 0 8px}p{margin:4px 0}</style></head><body>${slips}</body></html>`);
    win.document.close(); win.focus(); win.print();
  }
  return <Modal title={`Carnê ${agreement.sourceLabel}`} onClose={onClose} onKeyDown={financeTrap}>
    {error && <p role="alert">{error}</p>}
    {!data ? <p>Carregando parcelas…</p> : <><table className={styles.table} aria-label="Parcelas do carnê"><thead><tr><th>Parcela</th><th>Vencimento</th><th>Valor</th><th>Situação</th></tr></thead><tbody>
      {rows.map((row) => <tr key={row.id}><td>{row.kind === "down_payment" ? "Entrada" : `${row.number}/${row.count}`}</td><td>{brDate(row.due)}</td><td>{money(row.amountCents)}</td><td>{row.balanceCents === 0 ? "Paga" : row.daysOverdue > 0 ? `${row.daysOverdue} dias em atraso` : "Em aberto"}</td></tr>)}
    </tbody></table>
    <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>Fechar</button><button type="button" className="button button-primary" disabled={!rows.length} onClick={print}>Imprimir carnê</button></div></>}
  </Modal>;
}

function CreditLimitDialog({ tenant, customer, onClose, onSaved, onUnauthorized }: { tenant: string; customer: FinanceRow; onClose: () => void; onSaved: () => void; onUnauthorized: (error: unknown) => void }) {
  const { data, error } = usePage(tenant, `credit?customerId=${customer.customerId}`, 0, onUnauthorized) as unknown as { data: FinanceRow | null; error: string };
  const command = useFinanceCommand(tenant, onUnauthorized), [value, setValue] = useState("");
  return <Modal title={`Limite de crédito de ${customer.customerName}`} onClose={() => { if (!command.busy) onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => {
    event.preventDefault(); let cents: number | null = null;
    if (value.trim()) { try { cents = parseLiveMoney(value); } catch (failure) { command.setError(issue(failure)); return; } }
    void command.run("creditLimit.set", { customerId: customer.customerId, limitCents: cents }, onSaved);
  }}><fieldset className={op.form} disabled={command.busy}>{(error || command.error) && <p role="alert">{error || command.error}</p>}
    {data && <p>Em aberto {money(data.openCents)} · limite atual {data.limitCents == null ? "sem limite" : money(data.limitCents)}{data.daysOverdue > 0 ? ` · ${data.daysOverdue} dias em atraso` : ""}</p>}
    <Field label="Novo limite (vazio = sem limite)"><input inputMode="decimal" value={value} onChange={(event) => setValue(event.target.value)} /></Field>
    <p className={styles.note}>Vendas e OS a prazo que passarem do limite são bloqueadas; quem gerencia as contas pode liberar na hora da venda.</p>
    <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancelar</button><button type="submit" className="button button-primary">Salvar limite</button></div>
  </fieldset></form></Modal>;
}

/** Agenda da maquininha: bruto, taxa e líquido por parcela e por mês. */
export function CardReceivablesList({ tenant, rights, onUnauthorized }: { tenant: string; rights: string[]; onUnauthorized: (error: unknown) => void }) {
  const [status, setStatus] = useState("open"), [offset, setOffset] = useState(0), [revision, setRevision] = useState(0), [settling, setSettling] = useState<FinanceRow[] | null>(null), [selected, setSelected] = useState<string[]>([]);
  const { data, error } = usePage(tenant, `card-receivables?${new URLSearchParams({ status, limit: "25", offset: String(offset) })}`, revision, onUnauthorized);
  const command = useFinanceCommand(tenant, onUnauthorized);
  return <div>
    <p>Parcelas que a maquininha vai depositar. O valor só entra no saldo da conta quando você marca como recebido.</p>
    {(error || command.error) && <p className={styles.error} role="alert">{error || command.error}</p>}
    <div className={styles.filters}><Field label="Situação do recebível"><select aria-label="Situação do recebível" value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0); }}><option value="open">A receber</option><option value="settled">Recebidos</option><option value="reversed">Estornados</option><option value="all">Todos</option></select></Field></div>
    {!data ? <p className={styles.empty}>Carregando cartões…</p> : <>
      {!!data.months?.length && <div className={styles.tableWrap}><table className={styles.table} aria-label="Resumo por mês"><thead><tr><th>Mês</th><th>Parcelas</th><th>Bruto</th><th>Taxa</th><th>Líquido</th></tr></thead><tbody>
        {data.months.map((row) => <tr key={row.month}><td>{monthName(row.month)}</td><td>{row.count}</td><td>{money(row.grossCents)}</td><td>{money(row.feeCents)}</td><td><strong>{money(row.netCents)}</strong></td></tr>)}
      </tbody></table></div>}
      <div className={styles.tableWrap}><table className={styles.table} aria-label="Parcelas do cartão"><thead><tr><th>Vencimento</th><th>Cliente</th><th>Origem</th><th>Parcela</th><th>Bruto</th><th>Taxa</th><th>Líquido</th><th>Conta</th><th>Ações</th></tr></thead><tbody>
        {data.items.map((row) => <tr key={row.id}><td>{row.status === "open" && rights.includes("finance.receive") ? <label><input type="checkbox" aria-label={`Selecionar parcela ${row.number}/${row.count} de ${row.sourceLabel}`} checked={selected.includes(row.id)} onChange={(event) => setSelected((old) => event.target.checked ? [...old, row.id] : old.filter((id) => id !== row.id))} />{brDate(row.due)}</label> : brDate(row.due)}</td><td>{row.customerName}</td><td>{row.sourceLabel}</td><td>{row.cardType === "debit" ? "Débito" : `Crédito ${row.number}/${row.count}`}</td><td>{money(row.grossCents)}</td><td>{money(row.feeCents)}</td><td>{money(row.netCents)}</td><td>{row.accountName}</td>
          <td>{row.status === "settled" ? <span>Recebido em {accessDate(row.settledAt)}</span> : row.status === "reversed" ? <span>Estornado</span> : rights.includes("finance.receive") && <button disabled={command.busy} onClick={() => setSettling([row])}>Marcar como recebido</button>}</td></tr>)}
      </tbody></table></div>
      {selected.length > 0 && <button type="button" className="button button-secondary" disabled={command.busy} onClick={() => setSettling(data.items.filter((row) => selected.includes(row.id)))}>Marcar {selected.length} selecionadas como recebidas</button>}
      {!data.items.length && <p className={styles.empty}>Nenhuma parcela de cartão neste filtro.</p>}
      <Pager total={data.total} offset={offset} onOffset={setOffset} noun="parcelas" />
    </>}
    {settling && <div role="dialog" aria-label="Confirmar recebimento do cartão" className={styles.panel}>
      <p>{settling.length === 1 ? `Confirmar que ${money(settling[0].netCents)} da parcela ${settling[0].number}/${settling[0].count} (${settling[0].sourceLabel}) caiu em ${settling[0].accountName}?` : `Confirmar que ${settling.length} parcelas, total líquido de ${money(settling.reduce((sum, row) => sum + row.netCents, 0))}, caíram nas contas indicadas?`}</p>
      <div className="form-actions"><button type="button" className="button button-secondary" disabled={command.busy} onClick={() => setSettling(null)}>Cancelar</button>
        <button type="button" className="button button-primary" disabled={command.busy} onClick={() => void command.run("card.settle", settling.length === 1 ? { receivableId: settling[0].id } : { receivableIds: settling.map((row) => row.id) }, () => { setSettling(null); setSelected([]); setRevision((value) => value + 1); })}>Confirmar recebimento</button></div>
    </div>}
    {rights.includes("finance.accounts.manage") && <CardFees tenant={tenant} onUnauthorized={onUnauthorized} />}
  </div>;
}

const pct = (bps: number) => `${(bps / 100).toFixed(2).replace(".", ",")}%`;
function CardFees({ tenant, onUnauthorized }: { tenant: string; onUnauthorized: (error: unknown) => void }) {
  const [revision, setRevision] = useState(0), { data, error } = usePage(tenant, "card-fees", revision, onUnauthorized), command = useFinanceCommand(tenant, onUnauthorized);
  const [machine, setMachine] = useState(""), [type, setType] = useState("credit"), [min, setMin] = useState(1), [max, setMax] = useState(1), [fee, setFee] = useState(""), [days, setDays] = useState(30);
  function save(event: React.FormEvent) {
    event.preventDefault();
    const value = fee.trim().replace(",", "."); if (!/^\d{1,3}(\.\d{1,2})?$/.test(value)) { command.setError("Informe a taxa em %, com até duas casas."); return; }
    void command.run("cardFee.set", { machine: machine.trim(), type, minInstallments: type === "debit" ? 1 : min, maxInstallments: type === "debit" ? 1 : max, feeBps: Math.round(Number(value) * 100), firstDueDays: days }, () => { setFee(""); setRevision((old) => old + 1); });
  }
  return <details><summary>Taxas da maquininha</summary>
    <p>Cadastre a taxa de cada modalidade para o sistema calcular o líquido na venda. Alterar uma taxa vale para as próximas vendas.</p>
    {(error || command.error) && <p className={styles.error} role="alert">{error || command.error}</p>}
    {data && <div className={styles.tableWrap}><table className={styles.table} aria-label="Taxas cadastradas"><thead><tr><th>Maquininha</th><th>Modalidade</th><th>Taxa</th><th>Primeiro repasse</th><th>Ações</th></tr></thead><tbody>
      {data.items.map((row) => <tr key={row.id}><td>{row.machine}</td><td>{row.type === "debit" ? "Débito" : row.minInstallments === row.maxInstallments ? `Crédito ${row.minInstallments}x` : `Crédito ${row.minInstallments}x a ${row.maxInstallments}x`}</td><td>{pct(row.feeBps)}</td><td>D+{row.firstDueDays}</td>
        <td><button type="button" disabled={command.busy} onClick={() => void command.run("cardFee.set", { machine: row.machine, type: row.type, minInstallments: row.minInstallments, maxInstallments: row.maxInstallments, active: false }, () => setRevision((old) => old + 1))}>Remover taxa</button></td></tr>)}
    </tbody></table></div>}
    <form onSubmit={save}><fieldset className={op.form} disabled={command.busy}>
      <Field label="Nome da maquininha"><input required maxLength={80} value={machine} onChange={(event) => setMachine(event.target.value)} /></Field>
      <Field label="Modalidade da taxa"><select aria-label="Modalidade da taxa" value={type} onChange={(event) => { setType(event.target.value); setDays(event.target.value === "debit" ? 1 : 30); }}><option value="credit">Crédito</option><option value="debit">Débito</option></select></Field>
      {type === "credit" && <><Field label="De (parcelas)"><input type="number" min={1} max={24} value={min} onChange={(event) => setMin(Number(event.target.value))} /></Field><Field label="Até (parcelas)"><input type="number" min={min} max={24} value={max} onChange={(event) => setMax(Number(event.target.value))} /></Field></>}
      <Field label="Taxa (%)"><input required inputMode="decimal" value={fee} onChange={(event) => setFee(event.target.value)} /></Field>
      <Field label="Primeiro repasse (dias)"><input type="number" min={0} max={120} value={days} onChange={(event) => setDays(Number(event.target.value))} /></Field>
      <div className="form-actions"><button type="submit" className="button button-secondary">Salvar taxa</button></div>
    </fieldset></form>
  </details>;
}

const adjustTitles = { withdrawal: "Sangria", deposit: "Suprimento", transfer: "Transferir entre contas" };
/** Sangria/suprimento do caixa aberto e transferência entre contas: dinheiro que muda de lugar, sem ser receita. */
export function AdjustDialog({ tenant, kind, account, accounts, onClose, onSaved, onUnauthorized }: { tenant: string; kind: "withdrawal" | "deposit" | "transfer"; account: FinanceRow; accounts: FinanceRow[]; onClose: () => void; onSaved: () => void; onUnauthorized: (error: unknown) => void }) {
  const command = useFinanceCommand(tenant, onUnauthorized), [amount, setAmount] = useState(""), [reason, setReason] = useState(""), [target, setTarget] = useState("");
  const targets = accounts.filter((row) => row.active && row.id !== account.id);
  const hint = kind === "withdrawal" ? "Retira dinheiro do seu caixa aberto (ex.: levar para o cofre). Reduz o esperado no fechamento." : kind === "deposit" ? "Coloca dinheiro no seu caixa aberto (ex.: troco). Aumenta o esperado no fechamento." : "Move o valor de uma conta para outra. Caixa físico exige o seu turno aberto.";
  return <Modal title={adjustTitles[kind]} onClose={() => { if (!command.busy) onClose(); }} onCancel={(event) => { event.preventDefault(); if (!command.busy) onClose(); }} onKeyDown={financeTrap}><form onSubmit={(event) => {
    event.preventDefault(); let cents = 0; try { cents = parseLiveMoney(amount); } catch (failure) { command.setError(issue(failure)); return; }
    void command.run(kind === "transfer" ? "account.transfer" : "cash.adjust", kind === "transfer" ? { fromAccountId: account.id, toAccountId: target, amountCents: cents, reason } : { accountId: account.id, kind, amountCents: cents, reason }, onSaved);
  }}><fieldset className={op.form} disabled={command.busy}>{command.error && <p role="alert">{command.error}</p>}
    <p>{account.name} · saldo {money(account.balanceCents)}</p><p className={styles.note}>{hint}</p>
    {kind === "transfer" && <Field label="Conta de destino"><select aria-label="Conta de destino" required value={target} onChange={(event) => setTarget(event.target.value)}><option value="">Selecione</option>{targets.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}</select></Field>}
    <Field label="Valor"><input required inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} /></Field>
    <Field label="Motivo"><input required minLength={3} maxLength={300} value={reason} onChange={(event) => setReason(event.target.value)} /></Field>
    <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancelar</button><button type="submit" className="button button-primary" disabled={reason.trim().length < 3}>Confirmar</button></div>
  </fieldset></form></Modal>;
}
