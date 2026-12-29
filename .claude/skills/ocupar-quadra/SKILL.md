---
name: ocupar-quadra
description: Regras para qualquer código que reserve, remarque, cancele ou consulte horário de quadra, incluindo aulas, bloqueios, torneios, preço e horário de funcionamento. Use ao mexer em bookings ou class_sessions.
---

# Ocupar uma quadra

Tudo que ocupa uma quadra é uma linha em `bookings`, diferenciada por `kind`: `rental`, `class`, `block` ou `tournament`. Não crie outra tabela de ocupação. O código de referência é o `POST` de `src/modules/bookings/routes.ts`.

## Gravar

1. Abra uma transação.
2. Trave a linha da quadra com `.for('no key update')`, filtrando por `courtId` e `arenaId`. Sem linha, responda 404 `COURT_NOT_FOUND`.
3. Grave em `bookings`.
4. Fora da transação, traduza `bookings_no_overlap` para 409 `BOOKING_CONFLICT`.

A trava do passo 2 é obrigatória. Sem ela, gravações simultâneas que se sobrepõem entram em deadlock na constraint `EXCLUDE` e viram erro 500. Ao gravar em várias quadras, trave-as em ordem de id.

## Status

- `pending` e `confirmed` ocupam o horário. `canceled` e `expired` liberam.
- `expires_at` é o prazo de pagamento de uma `pending`, mas nada no código expira reservas ainda. Uma `pending` vencida continua ocupando o horário até o status mudar.
- Cancelar é mudar o status, nunca apagar a linha.

## Consultar

- Use `period && intervalo::tstzrange`, com `formatPeriod`. Os períodos são `[início, fim)`, então 18h-19h não conflita com 19h-20h.
- Para saber o que está ocupado, filtre por `pending` e `confirmed`.
- `opening_hours` e `price_rules` guardam dia da semana (0 = domingo) e hora local. Converta o horário para `arenas.timezone` antes de comparar.

## Aulas (`class_sessions`)

O código de referência é `src/modules/class-groups/schedule.ts` para agendar e `src/modules/class-sessions/cancel.ts` para cancelar.

- A reserva `kind: 'class'` e a aula nascem na mesma transação, com `period` idêntico: a FK `(booking_id, arena_id, period)` exige.
- Para remarcar, atualize o `period` da reserva. A aula acompanha por `ON UPDATE CASCADE`. Ainda não há rota que remarque.
- `sessions_teacher_no_overlap` impede o professor de dar duas aulas ao mesmo tempo, mesmo em arenas diferentes. Trave o professor com `lockActiveTeacher`, sempre depois da quadra, pelo mesmo motivo do deadlock.
- Cancele pela reserva. Quem mudar o status de uma reserva de aula muda também o da aula.
- Depois de mudar a agenda, chame `syncAttendances` para acertar a lista de alunos.

## Testes

Copie de `test/bookings.test.ts` os dois casos de simultaneidade: mesmo horário e sobreposição parcial. O segundo é o que revela o deadlock.
