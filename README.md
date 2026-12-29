# Quadras API

API de estudo para arenas de tênis, beach tennis e futevôlei: quadras, reservas, professores e alunos.

**Stack:** Node, TypeScript, Fastify, Zod, Drizzle, PostgreSQL e Vitest.

## Rodando

Precisa de Node 22.18 ou mais novo, pnpm e Docker.

```bash
pnpm install
cp .env.example .env
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm dev
```

A API sobe em http://localhost:3333 e a documentação em http://localhost:3333/docs.

O `db:seed` cria a conta `dona@exemplo.com`, senha `quadras123`, dona da Arena Exemplo.

## Login e permissões

`POST /auth/signup` e `POST /auth/login` devolvem um `token`, que vale 30 dias. Mande-o nas outras
rotas em `Authorization: Bearer <token>` (no `/docs`, pelo botão Authorize).

O cadastro envia um código de 6 dígitos por e-mail, que vale 15 minutos. Confirme em
`POST /auth/verify-email`. Antes disso a conta entra, mas não reserva nem participa de equipe.
Sem `SMTP_URL` no `.env`, o e-mail aparece no terminal onde a API está rodando.

Quem esqueceu a senha pede um código de 8 dígitos em `POST /auth/password/forgot` e o usa em
`POST /auth/password/reset` com a senha nova. A troca sai da conta em todos os aparelhos.

Depois de 20 logins errados do mesmo IP, ou 50 na mesma conta, a API responde 429 por até 15 minutos.
Cadastros param em 20 por hora por IP, e códigos em 5 por hora por e-mail.
A recuperação de senha aceita 20 pedidos por hora por IP.

| Ação                                                   | Cliente | Recepção | Gerente | Dono |
| ------------------------------------------------------ | ------- | -------- | ------- | ---- |
| Ver quadras e horários ocupados (nem precisa de login) | sim     | sim      | sim     | sim  |
| Reservar e cancelar as próprias reservas               | sim     | sim      | sim     | sim  |
| Cancelar qualquer reserva da arena                     |         | sim      | sim     | sim  |
| Cadastrar quadra e ver a equipe                        |         |          | sim     | sim  |
| Mudar a equipe                                         |         |          |         | sim  |

Os papéis valem por arena: quem é dono de uma é cliente nas outras.

## Limites de reserva

| Regra                          | Cliente          | Equipe da arena  |
| ------------------------------ | ---------------- | ---------------- |
| Duração                        | 30 min a 3 horas | 30 min a 3 horas |
| Horário que já passou          | não              | não              |
| Antecedência máxima            | 30 dias          | sem limite       |
| Reservas ativas ao mesmo tempo | 3 por arena      | sem limite       |

Uma reserva deixa de contar como ativa quando termina ou é cancelada. Os valores ficam em
`src/modules/bookings/limits.ts` e valem para todas as arenas.

## Testes

```bash
pnpm test                   # tudo
pnpm vitest test/auth       # só login
pnpm vitest test/courts     # só quadras
pnpm vitest test/bookings   # só reservas, reexecutando a cada mudança
```

Os testes usam um banco próprio (`quadras_test`), recriado a cada execução.

O GitHub Actions roda lint, typecheck e testes a cada push na `main` e em cada pull request
(`.github/workflows/ci.yml`).

## Estrutura

```text
drizzle/          migrations em SQL (fonte da verdade do banco)
src/db/           conexão, tabelas do Drizzle, migrate e seed
src/modules/      uma pasta por módulo
test/             testes de integração com banco real
```

As migrations são escritas à mão porque o Drizzle não gera `EXCLUDE`. Para criar outra:
`pnpm db:new-migration nome_da_mudanca`.

## Antes de publicar

- Defina `SMTP_URL` e `EMAIL_FROM`. Sem eles, ninguém recebe o código de confirmação.
- Se houver um proxy ou balanceador na frente, defina `TRUST_PROXY` com os IPs dele.
- Não rode o `db:seed`: a senha da conta de exemplo é pública.

## Ainda não tem

- Rota para criar arena (só o `db:seed` cria).
- Horário de funcionamento, preço e pagamento.
- Rotas de professores, turmas, reposição e convites (as tabelas já existem).
