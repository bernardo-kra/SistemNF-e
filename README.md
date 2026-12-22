# Sistem

Sistema de gestão para loja de eletrônicos que também faz assistência técnica. Reúne estoque, compras, vendas, ordens de serviço e recebimentos, com permissões por funcionário.

[Abrir a demonstração](https://sistemnf-e.onrender.com/demo/): não pede login, usa dados fictícios e salva só no seu navegador. O primeiro acesso pode demorar, porque o servidor gratuito hiberna.

![Visão geral da loja na demonstração](docs/imagens/visao-geral.png)

## O que faz

- **Vendas:** carrinho com desconto por item, entrada e parcelas. Confirmar reserva o estoque; a baixa só acontece na entrega.
- **Ordens de serviço:** entrada do equipamento, orçamento com versões, aprovação do cliente, testes, entrega e comprovante.
- **Compras:** lê o XML da nota do fornecedor, reaproveita produtos já vinculados e pergunta só sobre os que ficaram em dúvida.
- **Financeiro:** parcelas, cartão, caixa, estorno e contas a pagar.

![Lista de ordens de serviço](docs/imagens/ordens-de-servico.png)

A demonstração não tem tudo: cartão, estorno e contas a pagar só existem na área com login.

## Decisões

- **Um banco por empresa.** Um banco de controle guarda contas e acessos; os dados de cada loja ficam em outro PostgreSQL.
- **Repetir um pedido não duplica a venda.** Cada gravação leva um identificador, e a API reconhece a segunda tentativa depois de uma queda de conexão.
- **Edição simultânea gera conflito.** Se dois funcionários alteram o mesmo cadastro, o segundo é avisado em vez de apagar a mudança do primeiro.
- **Custo é uma permissão à parte.** Quem não a tem não recebe o preço de custo nem na resposta da API.
- **Valores em centavos**, como inteiros, para as parcelas fecharem com o total.

## Limitações

- Não emite nota fiscal. Há um simulador de NFS-e e a preparação do documento; o envio oficial está desabilitado.
- Peças usadas no conserto ainda não baixam do estoque pela ordem de serviço.
- Não há recuperação de senha por e-mail.
- Em 21/12/2026, 857 dos 876 testes passaram. Falham 9 da interface e 10 da API.

## Rodar

Next.js 16, React 19 e TypeScript na interface; Fastify, Better Auth e PostgreSQL na API. Precisa do Node.js 22.23 ou mais novo da linha 22, ou 24+.

```bash
npm install
npm run dev
```

Abra `http://127.0.0.1:3000/demo/`. Para usar login e banco, siga o [guia da API](server/README.md).

```bash
npm test                   # interface, com Playwright e Google Chrome
npm --prefix server test   # API, com um PostgreSQL temporário; não rode como root
```

As [regras de negócio](docs/16-regras-de-negocio.md) e os [requisitos](docs/17-requisitos-funcionais-e-nao-funcionais.md) estão em `docs`.

Bernardo Kraczkowski · [LinkedIn](https://www.linkedin.com/in/bernardo-chimoka-/) · [Portfólio](https://bernardokra.com.br/)
