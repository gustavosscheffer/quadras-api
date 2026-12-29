# Quadras API

API de estudo para arenas de tênis, beach tennis e futevôlei. Node 22.18+, TypeScript, Fastify 5, Zod 4, Drizzle, PostgreSQL 16 e Vitest.

Escreva em português: respostas, comentários, nomes de teste, `summary` das rotas e mensagens de erro. Identificadores, tabelas, URLs e `code` de erro ficam em inglês.

## Comandos

```bash
pnpm install                           # dependências
pnpm db:up                             # Postgres no Docker, porta 5433
pnpm db:migrate                        # aplica as migrations no banco de desenvolvimento
pnpm dev                               # http://localhost:3333, documentação em /docs
pnpm notifications                     # envia os avisos por e-mail; `--once` envia e termina
pnpm test                              # tudo
pnpm exec vitest run test/bookings     # um arquivo
pnpm typecheck
pnpm lint                              # `pnpm format` corrige
```

- Todo teste precisa do banco no ar e de `TEST_DATABASE_URL` no `.env` (copie de `.env.example`), porque o setup global recria o banco `quadras_test`.
- Uma mudança está pronta quando `pnpm test`, `pnpm typecheck` e `pnpm lint` passam. Se não der para rodar algum, diga qual.
- O gerenciador de pacotes é o pnpm. Não use `npm install`, que recria o `package-lock.json`.

## Onde fica cada coisa

- `drizzle/*.sql`: fonte da verdade do banco. Tem constraints, FKs e tabelas que o código ainda não usa. Leia antes de criar um módulo.
- `src/db/schema.ts`: só as tabelas que o código já usa, sem constraints nem FKs.
- `src/auth.ts`: senha, sessão e permissões (`authenticate`, `assertRole`, `findRole`, `findTeacherId`, `assertArenaVisible`, `authenticateAdmin`). `findConfirmedUser` acha a conta que a equipe indicou pelo e-mail.
- `src/contact.ts`: telefone, data de nascimento, CPF ou CNPJ e estado. Valida e tira a pontuação antes de guardar.
- `src/rate-limit.ts` e `src/email.ts`: limite de tentativas e envio por SMTP. Sem `SMTP_URL`, o e-mail sai no terminal.
- `src/modules/<modulo>/routes.ts`: rotas e consultas do módulo. Schemas Zod ficam no mesmo arquivo ou, quando crescem, em `schemas.ts`.
- `src/modules/arenas/routes.ts`: lista pública, criação e dados de cadastro da arena. `src/modules/admin/routes.ts`: aprovação, suspensão e administradores da plataforma.
- `src/modules/access-invitations/`: convites para a equipe, para professor e para aluno. A tabela `invitations` é outra coisa: o convite para uma vaga em aula, ainda sem rotas.
- `src/modules/auth/delete-account.ts`: exclusão da conta. `src/modules/learning/`: a área do aluno, só com o que é dele.
- `src/db/make-admin.ts`: `pnpm db:make-admin <email>`, que cria o primeiro administrador.
- `src/modules/recurring-bookings/`: reservas fixas, o mesmo horário toda semana.
- `src/modules/blocks/`: bloqueios e torneios. `src/modules/cancellations/`: quem cancelou e quando, para a equipe. `src/modules/my-bookings/`: `GET /bookings`, as reservas da pessoa em todas as arenas.
- `src/modules/teachers/`: professores de cada arena. `src/modules/teaching/`: o cadastro do próprio professor, fora das arenas. `src/modules/students/`: alunos, níveis, vínculo com o professor e observações.
- `src/modules/class-groups/`: turmas. `schedule.ts` agenda as aulas e `enrollments.ts` acerta a lista de alunos de cada uma. `src/modules/class-sessions/`: a agenda, a lista de cada aula e a presença. `cancel.ts` cancela a aula junto com a reserva.
- `src/modules/sports/`: lista de modalidades.
- `src/db/plain.ts`: texto sem acento e em minúsculas, para buscas e ordem alfabética.
- `src/modules/bookings/limits.ts`: duração, antecedência, máximo de reservas ativas, semanas da reserva fixa e intervalo dos horários livres.
- `src/modules/bookings/pricing.ts`: confere o funcionamento e calcula o preço da reserva.
- `src/modules/free-slots/routes.ts`: horários livres por dia, com as contas de `pricing.ts`.
- `src/modules/cancellation-policy/routes.ts`: prazo de cada arena para o cliente cancelar.
- `src/modules/notifications/`: `notify.ts` grava os avisos e tem os textos, `send.ts` cria os lembretes e envia os e-mails, `routes.ts` é a lista da conta. `src/send-notifications.ts` é o processo de envio.
- `src/weekly.ts`: formato e validação das faixas semanais de `opening_hours` e `price_rules`.
- `.github/workflows/ci.yml`: lint, typecheck e testes no GitHub.
- `src/app.ts`: registro dos módulos e tratamento de erros.
- `test/helpers.ts`: `setupApp()` e `createFixture()`, com duas arenas de uma quadra e um dono cada, e um cliente. As arenas abrem 24 horas e as quadras têm preço; quadra criada no teste precisa de `setPrice()`. `createUser()` cria outras contas já logadas, e `addTeacher()` e `addStudent()` põem gente na arena sem passar pelo convite. `outbox` guarda os e-mails do teste.

## Regras

- **Isolamento por arena.** As rotas de negócio ficam em `/arenas/:arenaId/...`. Toda consulta a dado de uma arena filtra por `arenaId`, inclusive a busca por id. Um recurso de outra arena responde 404.
- **Toda rota que grava exige login.** Comece por `authenticate(db, request)` e ponha `security: bearerAuth` no schema. Ação da equipe usa `assertRole(db, arenaId, user.id, [...])`. Sem login é 401, sem permissão ou sem e-mail confirmado é 403. `allowUnverified` é só para as rotas de `/auth`.
- **Papéis:** `owner` cuida da equipe e das quadras, `manager` das quadras, dos horários, dos preços e do prazo de cancelamento, `reception` das reservas. Quem não é da equipe é cliente: reserva e cancela só as próprias locações. Rotas públicas não mostram quem reservou.
- **Professor não é papel de equipe.** `teachers` é um por pessoa e vale em todas as arenas, e `arena_teachers` diz onde ela dá aula. `assertRole` não o reconhece: a rota que ele usa chama `findViewer`, que diz se a pessoa é da equipe, professor ou os dois. Desativar o professor na arena corta o acesso dele, mas mantém os vínculos, e só é possível sem turma ativa.
- **Entrar na arena é sempre por convite aceito**, na equipe, como professor ou como aluno. A única exceção é o dono, ao criar a arena. Não crie rota que ponha alguém direto. Convite respondido ou retirado é apagado.
- **Alunos:** todo aluno tem conta, por decisão do dono do projeto, e nome, telefone e nascimento vêm dela (`studentName`). `user_id` só está vazio em quem foi cadastrado antes disso, e o código trata esse caso. A equipe vê todos. O professor vê só os alunos ativos com vínculo atual com ele (`teacher_students.ended_at` vazio), e os outros respondem 404. Toda consulta de aluno que um professor alcança usa `isVisibleTo`. `notes` só sai para o professor que escreveu, nunca para a equipe. Podem ser menores de idade: não ponha dados de aluno em rota pública, aviso ou log.
- **Turmas e aulas:** `class_groups` é a turma, `class_sessions` é a aula de cada data (`sessions` são os logins), e cada aula tem uma linha em `bookings` com `kind = 'class'`. A data em que a quadra ou o professor está ocupado é pulada com `ON CONFLICT DO NOTHING` e volta em `skipped`. O professor vê só as turmas e aulas dele, marca presença e cancela a aula até o início. O cancelamento passa sempre por `POST /bookings/:id/cancel`, que muda a reserva e a aula juntas.
- **Lista da aula** (`attendances`) é gravada antes da aula. Quem mudar matrícula ou agenda chama `syncAttendances` na mesma transação. Matrícula pausada ocupa vaga, mas sai da lista.
- **Ordem das travas:** turma, arena, quadra, professor, aluno. Fora dessa ordem, pedidos simultâneos entram em deadlock.
- **Administrador da plataforma** (`users.platform_admin`) aprova, recusa e suspende arenas em `/admin`, com `authenticateAdmin`. Não é papel de arena e não dá permissão dentro de nenhuma. Nenhuma rota cria o primeiro.
- **Arena não aprovada** (`arenas.status`) responde 404 para quem é de fora e não recebe reserva nem da equipe. Rota pública de arena começa por `assertArenaVisible`; `assertRole` e `findRole` já escondem. `assertArenaApproved` roda dentro da transação da reserva, antes da trava da quadra, porque a arena pode ser suspensa no meio.
- **Arena suspensa** é uma arena já aprovada que saiu do ar, e segue as regras da não aprovada. As reservas feitas continuam valendo: rota em que o cliente cuida das que já tem usa `findRole` com `allowSuspended`. Ao reativar, volta a `approved`.
- **Quadra desativada** (`courts.active`) não recebe reservas novas e mantém as que tem. Quem reserva trava a quadra com `lockActiveCourt`.
- **Bloqueio e torneio** são linhas em `bookings`, uma por quadra, com `title`, que só a equipe vê. Nunca cancelam reserva: se houver alguma no caminho, nada é gravado e o erro diz quais são. Neles, `booked_by` é quem criou, então consulta de reservas de uma pessoa filtra por `kind = 'rental'`.
- **Lista pública** (`GET /arenas`) mostra só arenas aprovadas, a qualquer pessoa, com colunas escolhidas uma a uma no `select`. Coluna nova em `arenas` não entra nela sem decisão.
- **Dados pessoais.** O documento da arena só sai para o dono e para o administrador da plataforma, e o telefone do cliente só para ele e para a equipe da arena em que ele mesmo reservou (reserva fixa não basta, porque a equipe escolhe a conta pelo e-mail). Nunca devolva `arenas` ou `users` sem um schema de `response` que deixe esses campos de fora.
- **Data de nascimento** (`users.birth_date`) só sai em `/auth`, para a própria pessoa, e para a equipe da arena em que ela é aluna. Nunca para o professor, nem em rota pública, aviso ou log. Não há regra por idade, por decisão do dono do projeto.
- **Conta excluída** (`users.deleted_at`) continua como linha sem dados pessoais, para o histórico das arenas. Coluna nova com dado pessoal em `users`, `students` ou `teachers` precisa ser apagada em `delete-account.ts`. Quem der um acesso novo a uma conta trava a linha dela e confere `deleted_at`, como `takeInvitation`.
- **Telefone, data de nascimento e dados de cadastro da arena** são obrigatórios para criar, mas podem estar vazios em contas e arenas antigas. O código que os lê trata `null`.
- **O banco garante a regra.** Para unicidade e conflito, tente gravar e traduza a constraint com `violatesConstraint`. Não consulte antes para decidir, porque duas requisições simultâneas passariam.
- **Erros esperados** usam `AppError(status, 'CODE_ESTAVEL', 'Mensagem.')`. `details` acrescenta campos ao corpo. O resto vira 500 no handler de `src/app.ts`.
- **Horários** entram com fuso obrigatório e saem em UTC. Períodos são `[início, fim)`. Dia da semana e horário de funcionamento valem no fuso da arena (`arenas.timezone`).
- **Limites de reserva** valem só para locação feita em `POST /bookings`. A equipe não tem limite de antecedência, de reservas ativas nem de reservas por dia. Quem contar as reservas de um cliente trava a linha dele em `users`, sempre depois da quadra.
- **Funcionamento e preço** valem para toda locação, inclusive da equipe: sem horário ou sem preço em todo o período, a reserva é recusada. As rotas trocam a semana inteira, com a arena (horário) ou a quadra (preço) travada, porque o banco não impede faixas sobrepostas. O valor fica gravado na reserva e não muda depois.
- **Cancelamento:** o cliente cancela até `arenas.cancellation_notice_hours` antes do início, e a equipe a qualquer momento. Todo código que cancela grava `canceled_at` e `canceled_by` junto com o status, com a reserva travada. Repetir o cancelamento não muda quem cancelou.
- **Reserva fixa:** só a equipe cria. `recurring_bookings` guarda a série, e cada semana é uma linha em `bookings` com `recurring_booking_id`, que é o que ocupa a quadra, tem preço e se cancela. Semana ocupada é pulada com `ON CONFLICT DO NOTHING`. Essas linhas não contam no limite de reservas ativas. A série não tem status: acabou quando não sobra semana ativa.
- **Avisos:** a rota chama uma função de `notify.ts` com o `tx` da mudança e nunca envia e-mail ela mesma. Cada pessoa avisada é uma linha em `notifications`, que é ao mesmo tempo o item da lista e a fila de envio (`email_due_at` vazio quer dizer que não há o que enviar). O texto é gravado pronto. Mudança que se repete sem efeito não avisa, e uma série gera um aviso só. Os códigos de `/auth` não passam por aqui, porque a pessoa está esperando.
- **Horários livres** seguem as regras de `POST /bookings`. Ao mudar uma regra de reserva, mude também `listFreeSlots`.
- **Datas nos testes** de reserva são relativas a hoje (`nextWeek` em `test/helpers.ts`). Uma data fixa passa a falhar quando fica no passado.
- **Dinheiro** é inteiro em centavos (`price_cents`).
- **TypeScript roda direto no Node, sem build.** Importe com a extensão `.ts` e use `import type` para tipos. Não use `enum`, `namespace` nem propriedades de parâmetro no construtor.
- **Testes usam banco real** e `app.inject`. Não faça mock do banco.
- Comentários explicam o porquê, não o que a linha faz. Não crie camadas (repository, service) que o projeto ainda não tem.

## Cuidados

- Antes de publicar, siga "Antes de publicar" no `README.md`.
- Rota nova que confere senha ou código, ou que envia e-mail, precisa de `hitRateLimit`. Se o e-mail for um aviso, confira que ninguém consegue disparar muitos em sequência.
- Se a pasta não tiver `.git`, não há como desfazer. Avise antes de apagar ou reescrever arquivos.
- Ao concluir algo da lista "Ainda não tem" do `README.md`, atualize a lista.
