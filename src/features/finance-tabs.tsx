"use client";
import { useEffect, useState } from "react";
import { Field } from "@/components/ui";
import { accessDate, accessRequest, AccessError } from "@/lib/access-api";
import { money } from "@/lib/domain";
import { financeBase, ReceiptDialog, ReceiveEditor, useFinanceCommand, type FinanceRow } from "./finance-live";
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
  const [receive, setReceive] = useState<FinanceRow | null>(null), [receipt, setReceipt] = useState<FinanceRow | null>(null);
  const { data, error } = usePage(tenant, `agreements?${new URLSearchParams({ q: query, status, limit: "25", offset: String(offset) })}`, revision, onUnauthorized);
  const totals = data?.items.reduce((sum, row) => ({ balance: sum.balance + row.balanceCents, overdue: sum.overdue + row.overdueCents }), { balance: 0, overdue: 0 });
  return <div>
    <p>Vendas e OS com entrada, fiado ou parcelas. Ficam ativas até o último pagamento.</p>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.filters}><Field label="Buscar cliente no crediário"><input value={query} maxLength={100} onChange={(event) => { setQuery(event.target.value); setOffset(0); }} /></Field>
      <Field label="Situação do crediário"><select aria-label="Situação do crediário" value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0); }}><option value="active">Ativas</option><option value="overdue">Em atraso</option><option value="settled">Quitadas</option><option value="all">Todas</option></select></Field></div>
    {!data ? <p className={styles.empty}>Carregando crediário…</p> : <>
      {status !== "settled" && totals && data.items.length > 0 && <p><strong>Saldo nesta página: {money(totals.balance)}</strong> · Em atraso: {money(totals.overdue)}</p>}
      <div className={styles.tableWrap}><table className={styles.table}><thead><tr><th>Situação</th><th>Cliente</th><th>Origem</th><th>Total</th><th>Recebido</th><th>Saldo</th><th>Próximo vencimento</th><th>Ações</th></tr></thead><tbody>
        {data.items.map((row) => <tr key={row.agreementId}><td>{agreementStatus[row.status]}</td><td>{row.customerName}</td><td>{row.sourceLabel}</td><td>{money(row.principalCents)}</td><td>{money(row.paidCents)}</td><td>{money(row.balanceCents)}</td><td>{brDate(row.nextDue)}</td>
          <td><div className={op.actions}>{rights.includes("finance.receive") && row.balanceCents > 0 && <button onClick={() => setReceive(row)}>Receber {row.sourceLabel}</button>}</div></td></tr>)}
      </tbody></table></div>
      {!data.items.length && <p className={styles.empty}>Nenhum crediário neste filtro.</p>}
      <Pager total={data.total} offset={offset} onOffset={setOffset} noun="registros" />
    </>}
    {receive && <ReceiveEditor key={receive.agreementId} tenant={tenant} actorId={actorId} rights={rights} customer={{ customerId: receive.customerId, customerName: receive.customerName }} source={{ type: receive.sourceType, id: receive.sourceId, label: receive.sourceLabel }}
      onClose={() => setReceive(null)} onSaved={(payment) => { setReceive(null); setReceipt(payment); setRevision((value) => value + 1); }} onUnauthorized={onUnauthorized} />}
    {receipt && <ReceiptDialog payment={receipt} onClose={() => setReceipt(null)} />}
  </div>;
}

/** Agenda da maquininha: bruto, taxa e líquido por parcela e por mês. */
export function CardReceivablesList({ tenant, rights, onUnauthorized }: { tenant: string; rights: string[]; onUnauthorized: (error: unknown) => void }) {
  const [status, setStatus] = useState("open"), [offset, setOffset] = useState(0), [revision, setRevision] = useState(0), [settling, setSettling] = useState<FinanceRow | null>(null);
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
        {data.items.map((row) => <tr key={row.id}><td>{brDate(row.due)}</td><td>{row.customerName}</td><td>{row.sourceLabel}</td><td>{row.cardType === "debit" ? "Débito" : `Crédito ${row.number}/${row.count}`}</td><td>{money(row.grossCents)}</td><td>{money(row.feeCents)}</td><td>{money(row.netCents)}</td><td>{row.accountName}</td>
          <td>{row.status === "settled" ? <span>Recebido em {accessDate(row.settledAt)}</span> : row.status === "reversed" ? <span>Estornado</span> : rights.includes("finance.receive") && <button disabled={command.busy} onClick={() => setSettling(row)}>Marcar como recebido</button>}</td></tr>)}
      </tbody></table></div>
      {!data.items.length && <p className={styles.empty}>Nenhuma parcela de cartão neste filtro.</p>}
      <Pager total={data.total} offset={offset} onOffset={setOffset} noun="parcelas" />
    </>}
    {settling && <div role="dialog" aria-label="Confirmar recebimento do cartão" className={styles.panel}>
      <p>Confirmar que {money(settling.netCents)} da parcela {settling.number}/{settling.count} ({settling.sourceLabel}) caiu em {settling.accountName}?</p>
      <div className="form-actions"><button type="button" className="button button-secondary" disabled={command.busy} onClick={() => setSettling(null)}>Cancelar</button>
        <button type="button" className="button button-primary" disabled={command.busy} onClick={() => void command.run("card.settle", { receivableId: settling.id }, () => { setSettling(null); setRevision((value) => value + 1); })}>Confirmar recebimento</button></div>
    </div>}
  </div>;
}
