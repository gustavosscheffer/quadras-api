---
name: nova-migration
description: Cria uma migration SQL escrita à mão para mudar o banco (tabela, coluna, índice, constraint ou enum). Use em qualquer mudança de estrutura do PostgreSQL neste projeto.
---

# Nova migration

As migrations são SQL escrito à mão, porque o Drizzle não gera `EXCLUDE`.

1. Crie o arquivo vazio, com nome em português e snake_case:

   ```bash
   pnpm db:new-migration nome_da_mudanca
   ```

   O comando também atualiza `drizzle/meta/`. Não crie o `.sql` manualmente, porque sem a entrada no `_journal.json` ele não é aplicado.
2. Escreva o SQL no arquivo criado.
3. Atualize `src/db/schema.ts` se o código for usar o que mudou.
4. Rode `pnpm test`, que aplica todas as migrations em um banco novo.
5. Rode `pnpm db:migrate` para atualizar o banco de desenvolvimento.

## Não faça

- **Não rode `drizzle-kit generate` sem `--custom`, nem `drizzle-kit push`.** Os snapshots estão vazios e o `schema.ts` é parcial: o primeiro recria tabelas que já existem, e o segundo tenta igualar o banco a um schema incompleto.
- **Não edite uma migration já aplicada.** Ela não roda de novo. Crie outra.
- Mudança que apaga dados (`DROP`, troca de tipo com perda) precisa do ok do usuário.

## Convenções do schema

- Id: `bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY`.
- Texto em `text`, instantes em `timestamptz`, períodos em `tstzrange`, dinheiro em `integer` com sufixo `_cents` e `CHECK (... >= 0)`.
- Tabela que pertence a uma arena tem `arena_id bigint NOT NULL`. Se outra tabela apontar para ela, crie `UNIQUE (id, arena_id)` e use FK composta, para o banco impedir a mistura de arenas:

  ```sql
  FOREIGN KEY (student_id, arena_id) REFERENCES students (id, arena_id)
  ```

- Dê nome (`CONSTRAINT nome ...`) às constraints que a API vai traduzir em erro.
- Coluna `NOT NULL` nova em tabela com dados precisa de `DEFAULT` ou de preenchimento na mesma migration.
- Valor novo em enum (`ALTER TYPE ... ADD VALUE`) não pode ser usado na mesma transação, e o Drizzle aplica todas as migrations pendentes em uma só. Não use o valor novo em outra migration pendente.
- `test/helpers.ts` limpa `arenas, sports, users` com `CASCADE`. Tabela que não dependa de nenhuma delas precisa entrar nesse `TRUNCATE`.
