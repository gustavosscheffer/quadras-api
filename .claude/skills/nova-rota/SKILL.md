---
name: nova-rota
description: Cria ou altera rotas e módulos da API (professores, alunos, turmas, preços, login etc.), do schema do Drizzle aos testes. Use ao adicionar um endpoint, um módulo em src/modules ou um campo na resposta.
---

# Nova rota ou módulo

Referências: `src/modules/courts/routes.ts` para um módulo simples e `src/modules/bookings/` para um com `schemas.ts`, transação e `toResponse`.

1. **Leia a tabela em `drizzle/*.sql`.** Anote FKs compostas com `arena_id`, `UNIQUE`, `CHECK` e `EXCLUDE`: cada uma é um erro que a rota precisa traduzir. Se faltar tabela ou coluna, use a skill `nova-migration` primeiro. Se a rota ocupar uma quadra, siga também `ocupar-quadra`.
2. **Declare a tabela em `src/db/schema.ts`**, se ainda não estiver lá. Use `bigint(..., { mode: 'number' })` para ids e repita os nomes de coluna do SQL.
3. **Escreva a rota** em `src/modules/<modulo>/routes.ts`:
   - Exporte `async function <modulo>Routes(instance, { db })` e use `instance.withTypeProvider<ZodTypeProvider>()`.
   - Preencha `tags`, `summary`, `params`, `body` ou `querystring` e `response`. O `/docs` sai daí, e campos fora do schema de `response` não chegam ao cliente.
   - Ids na URL usam `z.coerce.number().int().positive()`. No corpo, sem `coerce`.
   - Filtre por `arenaId` em todo `select`, `update` e `delete`.
   - Grave em mais de uma tabela dentro de `db.transaction`, usando `tx` em todas as consultas.
4. **Registre em `src/app.ts`** com o prefixo `/arenas/:arenaId/<recurso>`, se o módulo for novo.
5. **Teste** em `test/<modulo>.test.ts`, com `setupApp()` e `createFixture()`.
6. **Rode** `pnpm test`, `pnpm typecheck` e `pnpm lint`.

## Status

| Situação | Status | Exemplo de `code` |
| --- | --- | --- |
| Criou | 201 | |
| Entrada inválida (automático pelo Zod) | 400 | `VALIDATION_ERROR` |
| Recurso não existe ou é de outra arena | 404 | `COURT_NOT_FOUND` |
| Conflito com o que já existe | 409 | `COURT_NAME_TAKEN` |
| Referência inexistente no corpo, fora do escopo da arena | 422 | `SPORT_NOT_FOUND` |

## Testes mínimos

- O caminho feliz, conferindo status e corpo.
- Entrada inválida.
- Acesso a um recurso de `otherArena`, que deve dar 404.
- Cada constraint traduzida, conferindo o `code`.
- Requisições simultâneas com `Promise.all`, quando houver disputa pelo mesmo recurso.
