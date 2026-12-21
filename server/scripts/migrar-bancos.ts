// Confere ou aplica as migrações pendentes em TODOS os bancos operacionais de TENANT_DATABASE_URLS (main e vagas).
// Sem --aplicar só lê e mostra a versão de cada banco. Não imprime URL nem senha, não apaga dados, não toca no banco de controle.
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { migrateTenant } from "../src/migrations.js";

export async function migrarBancos(adminUrl: string, tenantUrls: Record<string, string>, aplicar: boolean) {
  const base = new URL(adminUrl), saida: { banco: string; antes: string; depois: string }[] = [];
  if (base.hostname.includes("-pooler")) throw new Error("Use a conexão direta (DATABASE_URL_UNPOOLED).");
  // Confere todos os destinos antes de alterar o primeiro.
  for (const [banco, valor] of Object.entries(tenantUrls)) {
    const destino = new URL(valor);
    if (destino.hostname !== base.hostname || (destino.port || "5432") !== (base.port || "5432")) throw new Error(`O banco ${banco} está em outro servidor.`);
  }
  for (const [banco, valor] of Object.entries(tenantUrls)) {
    const destino = new URL(valor), url = new URL(base); url.pathname = destino.pathname;
    const pool = new Pool({ connectionString: url.toString(), max: 2, connectionTimeoutMillis: 15000 });
    try {
      const versao = async () => (await pool.query("SELECT max(version) AS v FROM schema_migrations WHERE version LIKE 'tenant_%'")).rows[0].v as string;
      const tabelas = async () => (await pool.query("SELECT c.relname AS nome FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','v')")).rows.map((r) => r.nome as string);
      const antes = await versao();
      if (!antes) throw new Error(`O banco ${banco} não tem migrações registradas.`);
      if (aplicar) {
        await migrateTenant(pool);
        // Concede só leitura e inclusão, e só no que o usuário da aplicação ainda não consegue ler (as tabelas novas).
        const usuario = decodeURIComponent(destino.username), papel = `"${usuario.replaceAll('"', '""')}"`;
        for (const nome of await tabelas()) {
          const alvo = `"${nome.replaceAll('"', '""')}"`;
          if (!(await pool.query("SELECT has_table_privilege($1,$2,'SELECT') AS ok", [usuario, `public.${alvo}`])).rows[0].ok) await pool.query(`GRANT SELECT,INSERT ON public.${alvo} TO ${papel}`);
        }
      }
      saida.push({ banco, antes, depois: await versao() });
    } finally { await pool.end(); }
  }
  return saida;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const aplicar = process.argv.includes("--aplicar");
  try {
    const url = new URL(process.env.DATABASE_URL_UNPOOLED ?? ""); url.searchParams.set("sslmode", "verify-full");
    console.table(await migrarBancos(url.toString(), JSON.parse(process.env.TENANT_DATABASE_URLS ?? ""), aplicar));
    console.log(aplicar ? "Migrações aplicadas." : "Somente leitura: nada foi alterado. Use --aplicar para migrar.");
  } catch (erro) {
    const e = erro as { code?: string; message?: string };
    console.error("Falhou:", e.code ?? "", e.code === "ERR_INVALID_URL" || erro instanceof SyntaxError ? "configuração ausente ou inválida." : e.message); process.exitCode = 1;
  }
}
