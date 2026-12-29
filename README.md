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

Para os [avisos](#avisos) saírem por e-mail, deixe também `pnpm notifications` rodando em outro terminal.

O `db:seed` cria a conta `dona@exemplo.com`, senha `quadras123`, dona da Arena Exemplo, que abre
todo dia das 6h às 23h. Pode ser rodado de novo: ele só completa o que falta.

## Login e permissões

`POST /auth/signup` e `POST /auth/login` devolvem um `token`, que vale 30 dias. Mande-o nas outras
rotas em `Authorization: Bearer <token>` (no `/docs`, pelo botão Authorize).

O cadastro pede nome, e-mail, telefone com DDD, data de nascimento e senha. Contas criadas antes de o
telefone ou a data serem pedidos continuam funcionando, com eles vazios. Para preencher ou corrigir, mande a `PATCH /auth/me` só o que
mudou, de `name`, `phone` e `birthDate` (AAAA-MM-DD).

Não há idade mínima nem regra por idade. A data de nascimento só aparece para a própria pessoa e
para a equipe das arenas em que ela aceitou ser aluna.

O cadastro envia um código de 6 dígitos por e-mail, que vale 15 minutos. Confirme em
`POST /auth/verify-email`. Antes disso a conta entra, mas não reserva nem participa de equipe.
Sem `SMTP_URL` no `.env`, o e-mail aparece no terminal onde a API está rodando.

Quem esqueceu a senha pede um código de 8 dígitos em `POST /auth/password/forgot` e o usa em
`POST /auth/password/reset` com a senha nova. A troca sai da conta em todos os aparelhos.

**Trocar o e-mail:** `POST /auth/email` com o e-mail novo e a senha atual manda um código para o endereço
novo, e nada muda até ele ser confirmado em `POST /auth/email/confirm`. A troca sai dos outros aparelhos e
avisa o endereço antigo.

**Excluir a conta:** `POST /auth/delete` com a senha atual. Não tem volta.

- Nome, e-mail, telefone e data de nascimento são apagados, e o e-mail fica livre para outro cadastro.
- Reservas, aulas e presenças antigas continuam no histórico das arenas, como "Conta excluída".
- Matrículas acabam, e a pessoa sai das equipes. As observações escritas por ela ou sobre ela são apagadas.
- É recusado para quem tem reserva pela frente, é o único dono de uma arena, dá aula em uma turma ativa ou é
  o único administrador da plataforma.

Depois de 20 logins errados do mesmo IP, ou 50 na mesma conta, a API responde 429 por até 15 minutos.
Cadastros param em 20 por hora por IP, e códigos em 5 por hora por e-mail.
A recuperação de senha aceita 20 pedidos por hora por IP.

| Ação                                                             | Cliente | Recepção | Gerente | Dono |
| ---------------------------------------------------------------- | ------- | -------- | ------- | ---- |
| Ver arenas, quadras e horários (nem precisa de login)            | sim     | sim      | sim     | sim  |
| Reservar e cancelar as próprias reservas                         | sim (*) | sim      | sim     | sim  |
| Cancelar qualquer reserva da arena                               |         | sim      | sim     | sim  |
| Criar [reserva fixa](#reservas-fixas)                            |         | sim      | sim     | sim  |
| [Bloquear quadra](#bloqueios-e-torneios)                         |         | sim      | sim     | sim  |
| Ver a [lista de cancelamentos](#cancelamento)                    |         | sim      | sim     | sim  |
| Ver nome e telefone de quem reservou (**)                        |         | sim      | sim     | sim  |
| Definir horário, preços e prazo de cancelamento                  |         |          | sim     | sim  |
| Cadastrar, editar e desativar quadra, e ver a equipe             |         |          | sim     | sim  |
| [Convidar](#convites) e ver alunos, e escolher o professor deles |         | sim      | sim     | sim  |
| Ver os [professores](#professores-e-alunos) da arena             |         | sim      | sim     | sim  |
| Matricular aluno e agendar [aulas](#turmas-e-aulas)              |         | sim      | sim     | sim  |
| Criar, mudar e encerrar [turma](#turmas-e-aulas)                 |         |          | sim     | sim  |
| [Convidar](#convites) e desativar professor                      |         |          | sim     | sim  |
| [Convidar](#convites) para a equipe e mudá-la                    |         |          |         | sim  |
| Ver e corrigir os dados de cadastro da arena                     |         |          |         | sim  |

(*) O cliente cancela até o [prazo da arena](#cancelamento).

(**) Em `GET /arenas/:arenaId/bookings/:bookingId/contact`. O telefone só aparece se a pessoa já fez
alguma reserva avulsa na arena.

Os papéis valem por arena: quem é dono de uma é cliente nas outras. O
[professor](#professores-e-alunos) é um acesso à parte, que não faz parte da equipe.

## Convites

Ninguém entra em uma arena sem aceitar, seja na equipe, como professor ou como aluno. O convite vai para quem
já tem conta com e-mail confirmado, em `POST /arenas/:arenaId/access-invitations`:

```json
{ "email": "ana@exemplo.com", "role": "student" }
```

- `role` é `owner`, `manager`, `reception`, `teacher` ou `student`. O dono convida para todos, o gerente
  chama professores e alunos, e a recepção, alunos.
- A pessoa recebe um aviso, vê os convites em `GET /access-invitations` e responde em
  `POST /access-invitations/:id/accept` ou `/decline`. Quem convidou é avisado da resposta.
- O convite vale 7 dias. `GET /arenas/:arenaId/access-invitations` lista os abertos, e `DELETE .../:id` retira um.
- Quem aceita ser aluno mostra à equipe nome, e-mail, telefone e data de nascimento. O professor dele vê só
  nome e telefone.

## Criar e aprovar arenas

Qualquer conta confirmada cria uma arena em `POST /arenas` e vira dona dela:

```json
{
  "name": "Arena Praia Norte",
  "slug": "praia-norte",
  "address": "Rua da Praia, 10, Centro",
  "city": "Santos",
  "state": "SP",
  "phone": "(13) 3456-7890",
  "document": "11.222.333/0001-81"
}
```

A arena nasce pendente. O dono já pode cadastrar quadras, horário, preços e equipe, mas ela não
aparece para os clientes (404) nem recebe reservas (`ARENA_NOT_APPROVED`). A situação e o motivo de
uma recusa aparecem para a equipe em `GET /auth/me`.

Quem aprova é o administrador da plataforma, um nível à parte dos papéis de arena:

| Rota                                     | O que faz                                                    |
| ---------------------------------------- | ------------------------------------------------------------ |
| `GET /admin/arenas?status=pending`       | Lista as arenas da situação, com o cadastro                  |
| `POST /admin/arenas/:arenaId/approve`    | Aprova uma arena pendente ou recusada                        |
| `POST /admin/arenas/:arenaId/reject`     | Recusa, com um motivo: `{ "reason": "..." }`                 |
| `POST /admin/arenas/:arenaId/suspend`    | Suspende uma arena aprovada, com um motivo, no mesmo formato |
| `POST /admin/arenas/:arenaId/reactivate` | Traz de volta uma arena suspensa                             |
| `GET /admin/admins`                      | Lista os administradores                                     |
| `POST /admin/admins`                     | Dá o nível a outra conta: `{ "email": "..." }`               |
| `DELETE /admin/admins/:userId`           | Tira o nível de alguém, menos do último                      |

O primeiro administrador só pode ser criado por quem tem acesso ao banco. Crie a conta, confirme o
e-mail e rode:

```bash
pnpm db:make-admin voce@exemplo.com
```

- O administrador vê as arenas pendentes, mas não muda nada dentro delas.
- Uma arena aprovada não pode mais ser recusada, mas pode ser [suspensa](#suspender-uma-arena).
- Cada conta cria no máximo 10 arenas por dia.
- `slug` é um nome único, com letras sem acento, números e hífen. `timezone` é opcional.

### Suspender uma arena

A arena suspensa some para os clientes (404) e não recebe reservas, nem da equipe (`ARENA_SUSPENDED`).
A equipe continua vendo tudo e lê o motivo em `GET /auth/me`.

- As reservas já feitas continuam valendo. O cliente as vê em [`GET /bookings`](#minhas-reservas) e pode
  cancelá-las dentro do prazo.
- Os donos são avisados da suspensão e da volta. Os clientes não são.

### Dados de cadastro da arena

Endereço, cidade, estado, telefone e CPF ou CNPJ são obrigatórios para criar uma arena. O dono os vê em
`GET /arenas/:arenaId/registration` e corrige em `PATCH` no mesmo endereço, mandando só o que mudou.

- `document` é o CNPJ da arena ou o CPF do responsável, e aceita o CNPJ com letras. A API confere os
  dígitos, o que pega erro de digitação, mas não consulta a Receita.
- Depois da aprovação, endereço, cidade, estado e telefone aparecem na [lista pública](#encontrar-uma-arena).
  O documento só aparece para o dono e o administrador da plataforma.
- Corrigir uma arena recusada a devolve para a fila de aprovação.
- Depois da aprovação, o documento já preenchido não muda (`ARENA_DOCUMENT_LOCKED`).
- Arenas criadas antes desses campos continuam funcionando, com eles vazios até o dono preencher.

## Encontrar uma arena

`GET /arenas?city=santos&state=SP` lista as arenas aprovadas, em ordem alfabética, com nome, endereço,
cidade, estado e telefone. Não precisa de login.

- `name` busca por parte do nome. `city` pede o nome completo da cidade. Os dois ignoram acentos e
  maiúsculas.
- Todos os filtros são opcionais e podem ser combinados.
- Cada página tem até 50 arenas. Para as seguintes, use `page=2`, `page=3` e assim por diante, até vir
  uma lista vazia.
- Arenas antigas sem os dados de cadastro aparecem com eles vazios (`null`), mas não nas buscas por cidade
  ou estado.
- Com o `id` da arena, veja as quadras em `GET /arenas/:arenaId/courts` e os
  [horários livres](#horários-livres).

## Editar e desativar uma quadra

`PATCH /arenas/:arenaId/courts/:courtId` muda `name`, `covered`, `sportIds` ou `active`. Mande só o que
mudou:

```json
{ "active": false }
```

- A quadra desativada some da lista e dos horários livres, e não recebe reservas (`COURT_INACTIVE`).
- As reservas já feitas nela continuam valendo. `upcomingBookings`, na resposta, diz quantas são.
- `GET /arenas/:arenaId/courts?includeInactive=true` mostra também as desativadas, só para a equipe. Para
  trazer uma de volta, mande `{ "active": true }`.

## Limites de reserva

| Regra                          | Cliente          | Equipe da arena  |
| ------------------------------ | ---------------- | ---------------- |
| Duração                        | 30 min a 3 horas | 30 min a 3 horas |
| Horário que já passou          | não              | não              |
| Antecedência máxima            | 30 dias          | sem limite       |
| Reservas ativas ao mesmo tempo | 3 por arena      | sem limite       |
| Reservas feitas em 24 horas    | 20               | sem limite       |

Uma reserva deixa de contar como ativa quando termina ou é cancelada. As semanas de uma
[reserva fixa](#reservas-fixas) não contam. O limite de 24 horas soma todas as arenas e conta também as
canceladas, para ninguém encher a equipe de avisos reservando e cancelando. Os valores ficam em
`src/modules/bookings/limits.ts` e valem para todas as arenas.

## Horário de funcionamento e preço

`PUT /arenas/:arenaId/opening-hours` define a semana inteira. Dia que não aparece fica fechado, e um
dia pode ter mais de uma faixa:

```json
[
  { "weekday": 1, "opensAt": "06:00", "closesAt": "12:00" },
  { "weekday": 1, "opensAt": "14:00", "closesAt": "24:00" }
]
```

`PUT /arenas/:arenaId/courts/:courtId/prices` define o preço por hora da quadra, em centavos:

```json
[
  { "weekday": 1, "startsAt": "06:00", "endsAt": "17:00", "pricePerHourCents": 8000 },
  { "weekday": 1, "startsAt": "17:00", "endsAt": "24:00", "pricePerHourCents": 12000 }
]
```

- `weekday` vai de 0 (domingo) a 6 (sábado), e as horas valem no fuso da arena.
- Quem fecha depois da meia-noite usa `24:00` e continua no dia seguinte a partir de `00:00`.
- Cada envio substitui o anterior. Reservas já feitas não mudam, nem o valor delas.
- Sem horário (`ARENA_CLOSED`) ou sem preço (`PRICE_NOT_SET`) em todo o período, a reserva é
  recusada, inclusive para a equipe. Para não cobrar, cadastre preço 0.
- Uma reserva que passa por duas faixas de preço paga cada trecho pelo valor da sua faixa. O total
  vem em `priceCents`.

## Cancelamento

Cada arena define até quantas horas antes do início o cliente pode cancelar, em
`PUT /arenas/:arenaId/cancellation-policy`:

```json
{ "noticeHours": 12 }
```

- Vai de 0 (até a hora de começar) a 720 (30 dias). A arena que não definir fica com 24.
- Depois do prazo, o cliente recebe `CANCELLATION_TOO_LATE`. A equipe cancela a qualquer momento.
- Vale o prazo do momento do cancelamento, inclusive para reservas feitas antes de ele mudar.
- Quem reserva já dentro do prazo não consegue cancelar sozinho.
- `GET /arenas/:arenaId/cancellations` mostra à equipe quem cancelou e quando, do mais novo para o mais
  antigo. Os cancelamentos feitos antes de a API guardar isso aparecem no fim, sem data.

## Minhas reservas

`GET /bookings` lista as reservas de quem está logado em todas as arenas, inclusive as semanas de reservas
fixas. `?when=upcoming` (o padrão) mostra as que ainda não terminaram, `past`, as que já passaram, e
`canceled`, as canceladas. Cada página tem até 50.

## Bloqueios e torneios

A equipe fecha uma ou mais quadras em `POST /arenas/:arenaId/blocks`:

```json
{
  "courtIds": [1, 2],
  "kind": "tournament",
  "title": "Copa de Verão",
  "startsAt": "2027-01-09T08:00:00-03:00",
  "endsAt": "2027-01-10T20:00:00-03:00"
}
```

- `kind` é `tournament` ou `block` (manutenção ou evento), que é o padrão. `title` só aparece para a equipe.
- Pode durar até 366 dias, já ter começado e cair fora do horário de funcionamento.
- Se já houver reserva em alguma das quadras, nada é bloqueado. O erro `BLOCK_CONFLICT` traz em `conflicts`
  até 50 reservas do caminho, com o nome do cliente, e em `conflictCount` o total. Cancele-as antes: cada
  cliente recebe o aviso.
- `GET` no mesmo endereço lista os que ainda não terminaram, um por quadra. Para liberar uma quadra, cancele
  o `id` dela em `POST /arenas/:arenaId/bookings/:id/cancel`.
- A [reserva fixa](#reservas-fixas) pula as semanas bloqueadas.

## Reservas fixas

A equipe da arena reserva o mesmo horário toda semana em `POST /arenas/:arenaId/recurring-bookings`:

```json
{
  "courtId": 1,
  "startsAt": "2027-01-05T18:00:00-03:00",
  "endsAt": "2027-01-05T19:00:00-03:00",
  "weeks": 12,
  "customerEmail": "cliente@exemplo.com"
}
```

- `startsAt` e `endsAt` são os da primeira semana. `weeks` conta com ela e vai de 2 a 26. Para
  continuar depois disso, crie outra.
- `customerEmail` é a conta confirmada do cliente. Sem ele, a reserva fica no nome de quem criou.
- Cada semana vira uma reserva comum, com as mesmas regras de horário e preço. O valor de todas é
  calculado na criação e não muda se o preço da quadra mudar.
- As semanas em que o horário já está ocupado ficam de fora e voltam em `skipped`. Se todas estiverem,
  a resposta é `BOOKING_CONFLICT` e nada é gravado.
- `GET` no mesmo endereço lista as que ainda têm semanas pela frente: todas para a equipe, só as próprias
  para o cliente. `GET /arenas/:arenaId/recurring-bookings/:id` mostra as semanas de uma.
- Para cancelar uma semana, cancele a reserva dela. Para cancelar todas as próximas, use
  `POST /arenas/:arenaId/recurring-bookings/:id/cancel`. O [prazo da arena](#cancelamento) vale para o
  cliente em cada semana: as que já passaram do prazo continuam valendo e voltam em `kept`.

## Professores e alunos

**Professores.** Entram por [convite](#convites). A mesma pessoa pode dar aula em várias arenas.

- O professor vê onde dá aula em `GET /teaching` e escreve a apresentação dele em `PATCH /teaching`.
- `PATCH /arenas/:arenaId/teachers/:teacherId` com `{ "active": false }` tira o acesso dele aos alunos da
  arena. Os vínculos ficam guardados e voltam com `true`. Outras arenas não mudam. Quem ainda tem turma não
  pode ser desativado.

**Alunos.** Todo aluno tem conta e entra por [convite](#convites). Nome, telefone e data de nascimento vêm da
conta, e só ele os corrige. Depois que ele aceita, a equipe define o nível em
`PUT /arenas/:arenaId/students/:studentId/levels`, com `[{ "sportId": 1, "level": 2 }]`, e o professor.

- Quem foi cadastrado antes de a conta ser obrigatória continua na lista. Para ligá-lo a uma conta sem perder
  nível, turmas e presenças, mande também o `studentId` dele no convite.
- `level` vai de 1 (iniciante) a 5 (avançado), um por modalidade. Os `sportId` estão em `GET /sports`.
- `PATCH /arenas/:arenaId/students/:studentId` com `{ "active": false }` desativa o aluno, o que encerra as
  matrículas dele.
- `PUT` e `DELETE /arenas/:arenaId/students/:studentId/teachers/:teacherId` fazem e encerram o vínculo com
  um professor. O aluno pode ter mais de um. Enquanto estiver em uma turma do professor, o vínculo não se
  encerra.

| O que                                 | Equipe | Professor do aluno | Outro professor |
| ------------------------------------- | ------ | ------------------ | --------------- |
| Ver nome, telefone e nível            | sim    | sim                |                 |
| Mudar o nível (`PUT .../levels`)      | sim    | sim                |                 |
| Ver a conta e os professores do aluno | sim    |                    |                 |
| Ver a data de nascimento              | sim    |                    |                 |
| Ver e escrever observações            |        | só as dele         |                 |

As observações (`PUT .../notes`) são de cada professor: nem o dono da arena as vê.

**Área do aluno.** `GET /learning` mostra as arenas em que a pessoa é aluna, com os níveis e as turmas dela.
`GET /learning/lessons` lista as próximas aulas, e com `?when=past`, as que já passaram, com a presença. Os
outros alunos da turma não aparecem.

## Turmas e aulas

O dono ou o gerente cria a turma em `POST /arenas/:arenaId/class-groups`:

```json
{
  "name": "Iniciantes de terça",
  "teacherId": 1,
  "courtId": 1,
  "sportId": 1,
  "minLevel": 1,
  "maxLevel": 2,
  "capacity": 6,
  "weekday": 2,
  "startsAt": "18:00",
  "durationMinutes": 60
}
```

Uma turma tem um dia da semana. Quem treina duas vezes por semana entra em duas turmas.

**Aulas.** Criar a turma não ocupa a quadra. A equipe agenda as datas em
`POST /arenas/:arenaId/class-groups/:classGroupId/sessions` com `{ "weeks": 12, "startsOn": "2027-01-05" }`:

- `weeks` vai de 1 a 26, uma aula por semana. Sem `startsOn`, continua depois da última aula agendada.
- Cada aula ocupa a quadra como uma reserva e precisa caber no horário de funcionamento.
- As datas em que a quadra ou o professor já está ocupado, mesmo em outra arena, ficam de fora e voltam em
  `skipped` com o motivo. Se todas estiverem, a resposta é `CLASS_CONFLICT` e nada é gravado.
- `scheduledUntil`, na turma, diz até quando há aulas. Nada é agendado sozinho.

**Matrículas.** Em `POST .../class-groups/:classGroupId/enrollments` com `{ "studentId": 1 }`:

- O nível do aluno na modalidade precisa estar entre os da turma, e precisa haver vaga.
- O aluno entra na lista das aulas já agendadas e fica vinculado ao professor.
- `PATCH .../enrollments/:enrollmentId` com `status` pausa (`paused`), retoma (`active`) ou encerra (`ended`).
  A pausada guarda a vaga.
- `plan` (`monthly`, `package` ou `single`) é só uma anotação enquanto não há pagamento.

**No dia da aula.** O professor vê a agenda dele em
`GET /arenas/:arenaId/class-sessions?from=...&to=...`, e a equipe vê a da arena toda.

- `GET .../class-sessions/:sessionId` traz a lista de alunos.
- `PUT .../class-sessions/:sessionId/attendance` marca a presença a partir do início da aula:
  `[{ "studentId": 1, "status": "present" }]`, ou `absent`. Dá para corrigir depois.
- Para cancelar uma aula, use o `bookingId` dela em `POST /arenas/:arenaId/bookings/:bookingId/cancel`. O
  professor cancela as dele até o início, e a equipe a qualquer momento, menos a que já tem presença.

**Mudar e encerrar.** `PATCH .../class-groups/:classGroupId` muda nome, professor, níveis e vagas, e o novo
professor assume as aulas já agendadas. `POST .../class-groups/:classGroupId/end` encerra as matrículas,
cancela as próximas aulas e não tem volta.

## Horários livres

`GET /arenas/:arenaId/free-slots?date=2027-01-05&minutes=90` mostra o que pode ser reservado no dia, por
quadra, com o preço de cada horário. Não precisa de login.

- `date` é o dia em que o horário começa, no fuso da arena.
- `minutes` é a duração, de 30 a 180. Sem ele, vale 60.
- `courtId` mostra uma quadra só.
- Os inícios vão de 30 em 30 minutos, então 18h-19h e 18h30-19h30 podem aparecer juntos.
- Além de 30 dias, a lista vem vazia. A equipe da arena, se mandar o token, vê qualquer data.
- Quem já tem 3 reservas ativas vê os horários, mas a reserva é recusada.

## Avisos

| O que aconteceu                        | Quem é avisado                                                            |
| -------------------------------------- | ------------------------------------------------------------------------- |
| Reserva feita pelo cliente             | o cliente                                                                 |
| Reserva fixa criada pela equipe        | o cliente (um aviso por série)                                            |
| Cancelamento pela equipe               | o cliente                                                                 |
| Cancelamento pelo cliente              | toda a equipe da arena                                                    |
| Faltam 3 horas para o jogo             | o cliente                                                                 |
| Arena nova, ou corrigida após a recusa | administradores da plataforma                                             |
| Arena aprovada ou recusada             | donos da arena                                                            |
| Arena suspensa ou reativada            | donos da arena                                                            |
| Aula cancelada                         | alunos com conta e o professor; a equipe, se foi o professor que cancelou |
| Turma encerrada                        | alunos com conta e o professor (um aviso só)                              |
| Convite para entrar em uma arena       | quem foi convidado                                                        |
| Convite aceito ou recusado             | quem convidou                                                             |

A equipe não é avisada das reservas que ela mesma faz ou cancela no próprio nome, nem recebe lembrete
delas. Quem reserva com menos de 3 horas de antecedência recebe só a confirmação.

**Na conta:** `GET /notifications` lista os avisos e diz quantos não foram lidos (`?unread=true` mostra só
esses). `POST /notifications/:id/read` marca um como lido, e `POST /notifications/read-all`, todos.
O lembrete se desliga em `PUT /notifications/settings` com `{ "bookingReminders": false }`.

**Por e-mail:** a API só grava o aviso no banco, junto com a mudança. Quem envia é outro processo:

```bash
pnpm notifications          # fica rodando e olha o banco a cada 10 segundos
pnpm notifications --once   # envia o que está pendente e termina
```

- Sem `SMTP_URL`, o e-mail aparece no terminal desse processo e conta como enviado.
- Se o envio falhar, ele tenta de novo depois de 2 min, 10 min, 1 h, 6 h e 24 h. Depois disso desiste do
  e-mail, e o aviso continua na lista da conta. O erro fica em `notifications.email_error`.
- Com o processo parado, os avisos se acumulam e saem quando ele voltar. Lembrete de jogo que já começou
  ou foi cancelado não sai.
- Em casos raros, um e-mail pode chegar repetido: se o processo cair logo depois de enviar.

Em hospedagem sem processo sempre ligado, defina `CRON_SECRET` e chame
`GET /notifications/send` de tempos em tempos, com `Authorization: Bearer <CRON_SECRET>`. O lembrete só
funciona bem se a chamada for frequente, por exemplo a cada 10 minutos. O agendador do plano gratuito da
Vercel roda só uma vez por dia, então lá é preciso um agendador de fora.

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
- Deixe `pnpm notifications` rodando, ou agende a chamada de `GET /notifications/send` ([avisos](#avisos)).
- Crie sua conta, confirme o e-mail e rode `pnpm db:make-admin` com ela no banco de produção.

## Ainda não tem

- Avisos por WhatsApp e no celular.
- Pagamento.
- Reposição e convites para vagas em aula (as tabelas já existem).
- Remarcar uma aula, trocar o dia, a hora ou a quadra de uma turma, e professor substituto em uma aula só.
- Apagar uma arena. O único dono de uma arena recusada, por exemplo, ainda não consegue excluir a conta.
