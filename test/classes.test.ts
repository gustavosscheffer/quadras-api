import { and, eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import {
  arenas,
  bookings,
  classSessions,
  courtSports,
  notifications,
  openingHours,
} from '../src/db/schema.ts'
import { nextWeek, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, ...add } = await setupApp()

type Person = { id: number; headers: { authorization: string } }
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT'

const HOUR = 60 * 60_000
const weekday = new Date(`${nextWeek}T12:00:00Z`).getUTCDay()
/** 18h em São Paulo, `weeks` semanas depois de `nextWeek`. */
const startOf = (weeks: number) =>
  new Date(Date.parse(`${nextWeek}T18:00:00-03:00`) + weeks * 7 * 24 * HOUR).toISOString()

/** Uma turma às 18h, níveis 1 a 3, duas vagas, com professora e recepção. */
async function setup() {
  const fixture = await createFixture()
  const { arena, court, sport, owner } = fixture
  await db.insert(courtSports).values({ courtId: court.id, sportId: sport.id })
  const request = (person: Person | null, method: Method, path: string, payload?: object) =>
    app.inject({
      method,
      url: `/arenas/${arena.id}/${path}`,
      headers: person?.headers,
      payload,
    })
  const addTeacher = async (name: string) => {
    const user = await createUser(name)
    return { ...user, teacherId: await add.addTeacher(arena.id, user.id) }
  }
  type More = { userId?: number; levels?: { sportId: number; level: number }[] }
  const addStudent = (name: string, more: More = {}) =>
    add.addStudent({ arenaId: arena.id, name, levels: [{ sportId: sport.id, level: 2 }], ...more })
  const teacher = await addTeacher('professora')
  const payload = {
    name: 'Iniciantes',
    teacherId: teacher.teacherId,
    courtId: court.id,
    sportId: sport.id,
    minLevel: 1,
    maxLevel: 3,
    capacity: 2,
    weekday,
    startsAt: '18:00',
  }
  const addGroup = async (changes: object = {}) => {
    const added = await request(owner, 'POST', 'class-groups', { ...payload, ...changes })
    expect(added.statusCode).toBe(201)
    return added.json()
  }
  const group = await addGroup()
  const url = `class-groups/${group.id}`
  return {
    ...fixture,
    request,
    addTeacher,
    addStudent,
    addGroup,
    payload,
    group,
    url,
    teacher,
    reception: await createUser('recepcao', { arenaId: arena.id, role: 'reception' }),
    schedule: (weeks: number, startsOn: string | undefined = nextWeek, path = url) =>
      request(owner, 'POST', `${path}/sessions`, { weeks, startsOn }),
    enroll: (studentId: number, path = url) =>
      request(owner, 'POST', `${path}/enrollments`, { studentId }),
    /** Muda a hora da aula, para testar o que depende de ela ter começado. */
    moveTo: async (bookingId: number, start: number) => {
      const period = { start: new Date(start), end: new Date(start + HOUR) }
      await db.update(bookings).set({ period }).where(eq(bookings.id, bookingId))
    },
  }
}

const studentsOf = (response: { json: () => { students: { id: number }[] } }) =>
  response.json().students.map((student) => student.id)

it('lista as modalidades sem login', async () => {
  const { sport } = await createFixture()
  expect((await app.inject('/sports')).json()).toEqual([{ id: sport.id, name: 'Beach tennis' }])
})

it('cria a turma e agenda uma aula por semana, que ocupa a quadra', async () => {
  const { request, group, url, teacher, court, sport, reception, customer, arena } = await setup()
  expect(group).toEqual({
    id: group.id,
    name: 'Iniciantes',
    teacher: { id: teacher.teacherId, name: 'professora' },
    court: { id: court.id, name: 'Areia 1' },
    sport: { id: sport.id, name: 'Beach tennis' },
    minLevel: 1,
    maxLevel: 3,
    capacity: 2,
    enrolled: 0,
    weekday,
    startsAt: '18:00',
    durationMinutes: 60,
    active: true,
    scheduledUntil: null,
  })

  const payload = { weeks: 3, startsOn: nextWeek }
  const response = await request(reception, 'POST', `${url}/sessions`, payload)
  expect(response.statusCode).toBe(201)
  const { scheduled, skipped } = response.json()
  expect(skipped).toEqual([])
  expect(scheduled.map((s: { startsAt: string }) => s.startsAt)).toEqual([0, 1, 2].map(startOf))
  expect(scheduled[0]).toEqual({
    id: expect.any(Number),
    bookingId: expect.any(Number),
    classGroup: { id: group.id, name: 'Iniciantes' },
    teacher: { id: teacher.teacherId, name: 'professora' },
    court: { id: court.id, name: 'Areia 1' },
    startsAt: startOf(0),
    endsAt: new Date(Date.parse(startOf(0)) + HOUR).toISOString(),
    capacity: 2,
    status: 'scheduled',
  })
  expect((await request(reception, 'GET', url)).json().scheduledUntil).toBe(startOf(2))

  const rental = await request(customer, 'POST', 'bookings', {
    courtId: court.id,
    startsAt: startOf(0),
    endsAt: scheduled[0].endsAt,
  })
  expect(rental.json().code).toBe('BOOKING_CONFLICT')
  const free = await app.inject(`/arenas/${arena.id}/free-slots?date=${nextWeek}`)
  expect(free.body).not.toContain(`"startsAt":"${startOf(0)}"`)

  // Sem data, continua de onde parou.
  const more = await request(reception, 'POST', `${url}/sessions`, { weeks: 1 })
  expect(more.json().scheduled).toMatchObject([{ startsAt: startOf(3) }])
})

it('sem data e sem aulas, começa na próxima ocorrência do dia', async () => {
  const { request, url, owner } = await setup()
  const response = await request(owner, 'POST', `${url}/sessions`, { weeks: 2 })
  const starts = response.json().scheduled.map((s: { startsAt: string }) => Date.parse(s.startsAt))
  expect(starts).toHaveLength(2)
  expect(starts[0]).toBeGreaterThan(Date.now())
  expect(starts[0]).toBeLessThanOrEqual(Date.now() + 7 * 24 * HOUR)
})

it('pula as datas ocupadas e diz o motivo de cada uma', async () => {
  const { request, url, schedule, customer, court, sport, owner, teacher, otherArena, otherOwner } =
    await setup()
  await request(customer, 'POST', 'bookings', {
    courtId: court.id,
    startsAt: startOf(1),
    endsAt: new Date(Date.parse(startOf(1)) + HOUR).toISOString(),
  })
  const first = await schedule(3)
  expect(first.json().scheduled).toHaveLength(2)
  expect(first.json().skipped).toMatchObject([{ startsAt: startOf(1), reason: 'court_busy' }])

  // A mesma professora em outra arena, com meia hora de sobreposição.
  const sportId = sport.id
  const [otherCourt] = (await app.inject(`/arenas/${otherArena.id}/courts`)).json()
  await db.insert(courtSports).values({ courtId: otherCourt.id, sportId })
  const inOther = (path: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/arenas/${otherArena.id}/${path}`,
      headers: otherOwner.headers,
      payload,
    })
  const teacherId = await add.addTeacher(otherArena.id, teacher.id)
  const otherGroup = await inOther('class-groups', {
    name: 'Outra',
    teacherId: teacherId,
    courtId: otherCourt.id,
    sportId,
    minLevel: 1,
    maxLevel: 5,
    capacity: 4,
    weekday,
    startsAt: '18:30',
  })
  const other = await inOther(`class-groups/${otherGroup.json().id}/sessions`, {
    weeks: 3,
    startsOn: nextWeek,
  })
  expect(other.json().scheduled).toMatchObject([{ startsAt: expect.any(String) }])
  expect(other.json().skipped.map((s: { reason: string }) => s.reason)).toEqual([
    'teacher_busy',
    'teacher_busy',
  ])
  // A data pulada por causa da professora não deixa a quadra ocupada.
  const left = await db.$count(
    bookings,
    and(eq(bookings.arenaId, otherArena.id), eq(bookings.kind, 'class')),
  )
  expect(left).toBe(1)

  const again = await schedule(1)
  expect(again.statusCode).toBe(409)
  expect(again.json()).toMatchObject({
    code: 'CLASS_CONFLICT',
    skipped: [{ startsAt: startOf(0), reason: 'already_scheduled' }],
  })
  expect((await request(owner, 'GET', url)).json().scheduledUntil).toBe(startOf(2))
})

it('agendamentos simultâneos não se sobrepõem nem viram erro 500', async () => {
  const { schedule, addGroup, url } = await setup()
  const late = await addGroup({ name: 'Tarde', startsAt: '18:30' })
  const responses = await Promise.all([
    schedule(5),
    schedule(5, nextWeek, `class-groups/${late.id}`),
    schedule(5, nextWeek, url),
  ])
  expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409, 409])
  expect(await db.$count(classSessions)).toBe(5)
  expect(await db.$count(bookings)).toBe(5)
})

it('recusa aula com a arena fechada ou suspensa, e modalidade que a quadra não tem', async () => {
  const { request, schedule, owner, arena, payload, addTeacher } = await setup()
  const wrong = await request(owner, 'POST', 'class-groups', { ...payload, sportId: 999 })
  expect(wrong.statusCode).toBe(422)
  expect(wrong.json().code).toBe('SPORT_NOT_ON_COURT')
  const levels = await request(owner, 'POST', 'class-groups', { ...payload, minLevel: 4 })
  expect(levels.statusCode).toBe(400)
  const { teacherId } = await addTeacher('professor')
  await request(owner, 'PATCH', `teachers/${teacherId}`, { active: false })
  const inactive = await request(owner, 'POST', 'class-groups', { ...payload, teacherId })
  expect(inactive.json().code).toBe('TEACHER_INACTIVE')

  await db.delete(openingHours).where(eq(openingHours.arenaId, arena.id))
  expect((await schedule(1)).json().code).toBe('ARENA_CLOSED')
  await db
    .update(arenas)
    .set({ status: 'suspended', suspendedAt: new Date(), suspensionReason: 'teste' })
    .where(eq(arenas.id, arena.id))
  expect((await schedule(1)).json().code).toBe('ARENA_SUSPENDED')
})

it('a matrícula entra nas aulas futuras, e pausar ou encerrar tira', async () => {
  const { request, schedule, enroll, addStudent, owner, url, teacher } = await setup()
  const session = (await schedule(1)).json().scheduled[0]
  const ana = await addStudent('Ana')
  const enrolled = await enroll(ana)
  expect(enrolled.statusCode).toBe(201)
  expect(enrolled.json()).toEqual({
    id: expect.any(Number),
    student: { id: ana, name: 'Ana' },
    plan: 'monthly',
    status: 'active',
    startedOn: expect.any(String),
    endedOn: null,
  })
  const list = () => request(teacher, 'GET', `class-sessions/${session.id}`)
  expect((await list()).json().students).toEqual([
    { id: ana, name: 'Ana', origin: 'enrollment', status: 'expected' },
  ])
  // O aluno da turma passa a ser aluno da professora.
  expect((await request(teacher, 'GET', `students/${ana}`)).statusCode).toBe(200)

  const change = (status: string) =>
    request(owner, 'PATCH', `${url}/enrollments/${enrolled.json().id}`, { status })
  expect((await change('paused')).json().status).toBe('paused')
  expect(studentsOf(await list())).toEqual([])
  // A aula agendada durante a pausa também o recebe quando ele volta.
  const later = (await schedule(2)).json().scheduled[0]
  await change('active')
  expect(studentsOf(await list())).toEqual([ana])
  expect(studentsOf(await request(owner, 'GET', `class-sessions/${later.id}`))).toEqual([ana])

  const ended = await change('ended')
  expect(ended.json()).toMatchObject({ status: 'ended', endedOn: expect.any(String) })
  expect(studentsOf(await list())).toEqual([])
  expect((await change('active')).json().code).toBe('ENROLLMENT_ENDED')
  expect((await enroll(ana)).statusCode).toBe(201)
})

it('não passa das vagas, nem com matrículas simultâneas, e a pausada guarda a vaga', async () => {
  const { request, enroll, addStudent, owner, url } = await setup()
  const ids = [await addStudent('Ana'), await addStudent('Bia'), await addStudent('Caio')]
  const responses = await Promise.all(ids.map((id) => enroll(id)))
  expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 201, 409])
  const refused = responses.findIndex((r) => r.statusCode === 409)
  expect(responses[refused]?.json().code).toBe('CLASS_GROUP_FULL')

  const [first] = (await request(owner, 'GET', url)).json().enrollments
  await request(owner, 'PATCH', `${url}/enrollments/${first.id}`, { status: 'paused' })
  expect((await enroll(ids[refused] as number)).json().code).toBe('CLASS_GROUP_FULL')
  expect((await enroll(first.student.id)).json().code).toBe('ALREADY_ENROLLED')
  const smaller = await request(owner, 'PATCH', url, { capacity: 1 })
  expect(smaller.json().code).toBe('CAPACITY_BELOW_ENROLLED')
  await request(owner, 'PATCH', url, { capacity: 3 })
  expect((await enroll(ids[refused] as number)).statusCode).toBe(201)
})

it('só matricula aluno ativo, da arena e com nível da turma', async () => {
  const { request, enroll, addStudent, owner, sport, otherArena } = await setup()
  const code = async (id: number) => (await enroll(id)).json().code
  expect(await code(await addStudent('Sem nível', { levels: [] }))).toBe('STUDENT_LEVEL_NOT_SET')
  const advanced = await addStudent('Bia', { levels: [{ sportId: sport.id, level: 5 }] })
  expect(await code(advanced)).toBe('STUDENT_LEVEL_MISMATCH')
  const gone = await addStudent('Caio')
  await request(owner, 'PATCH', `students/${gone}`, { active: false })
  expect(await code(gone)).toBe('STUDENT_INACTIVE')
  const outsider = await add.addStudent({ arenaId: otherArena.id, name: 'Zeca' })
  expect(await code(outsider)).toBe('STUDENT_NOT_FOUND')
})

it('marca presença a partir do início, aos poucos e com correção', async () => {
  const { request, schedule, enroll, addStudent, moveTo, teacher, owner } = await setup()
  const [ana, bia, caio] = [
    await addStudent('Ana'),
    await addStudent('Bia'),
    await addStudent('Caio'),
  ]
  await enroll(ana)
  await enroll(bia)
  const session = (await schedule(1)).json().scheduled[0]
  const mark = (person: Person, ...marks: object[]) =>
    request(person, 'PUT', `class-sessions/${session.id}/attendance`, marks)

  const early = await mark(teacher, { studentId: ana, status: 'present' })
  expect(early.json().code).toBe('CLASS_SESSION_NOT_STARTED')
  await moveTo(session.bookingId, Date.now() - HOUR / 2)

  const first = await mark(teacher, { studentId: ana, status: 'present' })
  expect(first.json()).toMatchObject({
    status: 'done',
    students: [{ status: 'present' }, { status: 'expected' }],
  })
  const fixed = await mark(
    owner,
    { studentId: ana, status: 'absent' },
    { studentId: bia, status: 'present' },
  )
  expect(fixed.json().students).toMatchObject([{ status: 'absent' }, { status: 'present' }])

  // Um aluno de fora desfaz o pedido inteiro.
  const outsider = await mark(
    teacher,
    { studentId: ana, status: 'present' },
    { studentId: caio, status: 'present' },
  )
  expect(outsider.statusCode).toBe(422)
  expect(outsider.json().code).toBe('STUDENT_NOT_IN_SESSION')
  const after = await request(owner, 'GET', `class-sessions/${session.id}`)
  expect(after.json().students[0].status).toBe('absent')

  const cancel = await request(owner, 'POST', `bookings/${session.bookingId}/cancel`)
  expect(cancel.json().code).toBe('CLASS_SESSION_DONE')
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, session.bookingId))
  expect(booking?.status).toBe('confirmed')
})

it('o professor cancela a aula dele, libera a quadra e avisa alunos e equipe', async () => {
  const { request, schedule, enroll, addStudent, teacher, customer, owner, reception, court } =
    await setup()
  await enroll(await addStudent('Ana', { userId: customer.id }))
  await enroll(await addStudent('Bia'))
  const session = (await schedule(1)).json().scheduled[0]
  const cancel = () => request(teacher, 'POST', `bookings/${session.bookingId}/cancel`)
  expect((await cancel()).json()).toMatchObject({ kind: 'class', status: 'canceled' })
  expect((await cancel()).statusCode).toBe(200)
  const shown = await request(teacher, 'GET', `class-sessions/${session.id}`)
  expect(shown.json().status).toBe('canceled')

  const notices = await db.select().from(notifications)
  expect(notices.map((n) => n.userId).sort()).toEqual([owner.id, customer.id, reception.id].sort())
  expect(notices[0]).toMatchObject({ kind: 'class_canceled', bookingId: session.bookingId })
  expect(notices[0]?.body).toContain('professora cancelou a aula da turma Iniciantes')
  // O nome do aluno não vai no aviso.
  expect(notices.map((n) => n.body).join()).not.toContain('Ana')

  const rental = await request(customer, 'POST', 'bookings', {
    courtId: court.id,
    startsAt: session.startsAt,
    endsAt: session.endsAt,
  })
  expect(rental.statusCode).toBe(201)
})

it('a equipe cancela e avisa a professora, sem avisar a própria equipe', async () => {
  const { request, schedule, teacher, owner } = await setup()
  const session = (await schedule(1)).json().scheduled[0]
  await request(owner, 'POST', `bookings/${session.bookingId}/cancel`)
  const notices = await db.select().from(notifications)
  expect(notices.map((n) => n.userId)).toEqual([teacher.id])
  expect(notices[0]?.body).toContain('A arena cancelou a aula')
  const mark = await request(teacher, 'PUT', `class-sessions/${session.id}/attendance`, [
    { studentId: 1, status: 'present' },
  ])
  expect(mark.json().code).toBe('CLASS_SESSION_CANCELED')
  // A data cancelada pode ser agendada de novo.
  expect((await schedule(1)).statusCode).toBe(201)
})

it('o professor não cancela aula dos outros, aula que já começou nem reserva', async () => {
  const { request, schedule, addTeacher, moveTo, teacher, owner, court } = await setup()
  const other = await addTeacher('professor')
  const session = (await schedule(1)).json().scheduled[0]
  const cancel = (person: Person, id: number) => request(person, 'POST', `bookings/${id}/cancel`)
  expect((await cancel(other, session.bookingId)).statusCode).toBe(403)

  const rental = await request(owner, 'POST', 'bookings', {
    courtId: court.id,
    startsAt: startOf(1),
    endsAt: new Date(Date.parse(startOf(1)) + HOUR).toISOString(),
  })
  expect((await cancel(teacher, rental.json().id)).statusCode).toBe(403)

  await moveTo(session.bookingId, Date.now() - HOUR / 2)
  const late = await cancel(teacher, session.bookingId)
  expect(late.statusCode).toBe(422)
  expect(late.json().code).toBe('CLASS_SESSION_STARTED')
  expect((await cancel(owner, session.bookingId)).statusCode).toBe(200)
})

it('cada professor vê só as turmas e aulas dele, sem o plano dos alunos', async () => {
  const { request, schedule, enroll, addTeacher, addStudent, addGroup, teacher, owner, url } =
    await setup()
  const other = await addTeacher('professor')
  const theirs = await addGroup({ teacherId: other.teacherId, startsAt: '20:00' })
  const student = await addStudent('Ana')
  await enroll(student)
  const mine = (await schedule(1)).json().scheduled[0]
  const hidden = (await schedule(1, nextWeek, `class-groups/${theirs.id}`)).json().scheduled[0]

  const range = `from=${startOf(-1)}&to=${startOf(4)}`
  const agenda = await request(teacher, 'GET', `class-sessions?${range}`)
  expect(agenda.json()).toEqual([mine])
  const all = await request(owner, 'GET', `class-sessions?${range}`)
  expect(all.json()).toEqual([mine, hidden])
  const filtered = await request(
    owner,
    'GET',
    `class-sessions?${range}&teacherId=${other.teacherId}`,
  )
  expect(filtered.json()).toEqual([hidden])

  expect((await request(teacher, 'GET', 'class-groups')).json()).toHaveLength(1)
  const detail = (await request(teacher, 'GET', url)).json()
  expect(detail.enrollments).toHaveLength(1)
  expect(detail.enrollments[0]).not.toHaveProperty('plan')
  for (const path of [`class-groups/${theirs.id}`, `class-sessions/${hidden.id}`]) {
    expect((await request(teacher, 'GET', path)).statusCode).toBe(404)
  }
  const mark = await request(teacher, 'PUT', `class-sessions/${hidden.id}/attendance`, [
    { studentId: student, status: 'present' },
  ])
  expect(mark.statusCode).toBe(404)
})

it('permissões: professor não mexe na turma, recepção matricula mas não cria, e fora não vê', async () => {
  const { request, addStudent, teacher, reception, customer, otherOwner, url, payload } =
    await setup()
  const studentId = await addStudent('Ana')
  for (const person of [teacher, reception]) {
    expect((await request(person, 'POST', 'class-groups', payload)).statusCode).toBe(403)
    expect((await request(person, 'PATCH', url, { name: 'x' })).statusCode).toBe(403)
    expect((await request(person, 'POST', `${url}/end`)).statusCode).toBe(403)
  }
  const enrollments = `${url}/enrollments`
  expect((await request(teacher, 'POST', enrollments, { studentId })).statusCode).toBe(403)
  expect((await request(teacher, 'POST', `${url}/sessions`, { weeks: 1 })).statusCode).toBe(403)
  expect((await request(reception, 'POST', enrollments, { studentId })).statusCode).toBe(201)
  expect((await request(null, 'GET', 'class-groups')).statusCode).toBe(401)
  for (const person of [customer, otherOwner]) {
    expect((await request(person, 'GET', 'class-groups')).statusCode).toBe(403)
    expect((await request(person, 'GET', url)).statusCode).toBe(403)
  }
})

it('trocar o professor vale para as aulas agendadas, se ele estiver livre', async () => {
  const { request, schedule, enroll, addTeacher, addStudent, addGroup, owner, url, court, sport } =
    await setup()
  const other = await addTeacher('professor')
  const student = await addStudent('Ana')
  await enroll(student)
  const session = (await schedule(1)).json().scheduled[0]

  const second = await request(owner, 'POST', 'courts', { name: 'Areia 2', sportIds: [sport.id] })
  expect(court.id).not.toBe(second.json().id)
  const busy = await addGroup({ teacherId: other.teacherId, courtId: second.json().id })
  const busyUrl = `class-groups/${busy.id}`
  expect((await schedule(1, nextWeek, busyUrl)).statusCode).toBe(201)
  const refused = await request(owner, 'PATCH', url, { teacherId: other.teacherId })
  expect(refused.statusCode).toBe(409)
  expect(refused.json().code).toBe('TEACHER_BUSY')

  await request(owner, 'POST', `${busyUrl}/end`)
  const changed = await request(owner, 'PATCH', url, { teacherId: other.teacherId, capacity: 5 })
  expect(changed.json().teacher.id).toBe(other.teacherId)
  const shown = await request(other, 'GET', `class-sessions/${session.id}`)
  expect(shown.json()).toMatchObject({ capacity: 5, teacher: { id: other.teacherId } })
  expect((await request(other, 'GET', `students/${student}`)).statusCode).toBe(200)
})

it('encerrar a turma cancela as aulas futuras e avisa uma vez só', async () => {
  const { request, schedule, enroll, addStudent, moveTo, owner, teacher, customer, url } =
    await setup()
  await enroll(await addStudent('Ana', { userId: customer.id }))
  const { scheduled } = (await schedule(3)).json()
  await moveTo(scheduled[0].bookingId, Date.now() - 2 * HOUR)

  const ended = await request(owner, 'POST', `${url}/end`)
  expect(ended.json()).toMatchObject({ active: false, enrolled: 0, scheduledUntil: null })
  const range = `from=${startOf(-2)}&to=${startOf(4)}`
  const sessions = (await request(owner, 'GET', `class-sessions?${range}`)).json()
  expect(sessions.map((s: { status: string }) => s.status)).toEqual([
    'scheduled',
    'canceled',
    'canceled',
  ])
  expect(await db.$count(bookings, eq(bookings.status, 'canceled'))).toBe(2)
  const notices = await db.select().from(notifications)
  expect(notices.map((n) => n.userId).sort()).toEqual([teacher.id, customer.id].sort())
  expect(notices[0]?.body).toContain('Aulas canceladas (2)')

  expect((await request(owner, 'GET', 'class-groups')).json()).toEqual([])
  expect((await request(owner, 'GET', 'class-groups?includeEnded=true')).json()).toHaveLength(1)
  expect((await schedule(1)).json().code).toBe('CLASS_GROUP_ENDED')
})

it('desativar o aluno abre a vaga, e o professor com turma não pode ser desativado', async () => {
  const { request, schedule, enroll, addStudent, arena, owner, teacher, url } = await setup()
  const student = await addStudent('Ana')
  await enroll(student)
  const session = (await schedule(1)).json().scheduled[0]

  const link = `students/${student}/teachers/${teacher.teacherId}`
  const unlink = await app.inject({
    method: 'DELETE',
    url: `/arenas/${arena.id}/${link}`,
    headers: owner.headers,
  })
  expect(unlink.json().code).toBe('STUDENT_IN_CLASS')
  const disable = () => request(owner, 'PATCH', `teachers/${teacher.teacherId}`, { active: false })
  expect((await disable()).json().code).toBe('TEACHER_HAS_CLASSES')
  expect((await request(teacher, 'GET', 'class-groups')).statusCode).toBe(200)

  await request(owner, 'PATCH', `students/${student}`, { active: false })
  expect((await request(owner, 'GET', url)).json()).toMatchObject({ enrolled: 0, enrollments: [] })
  expect(studentsOf(await request(owner, 'GET', `class-sessions/${session.id}`))).toEqual([])
  await request(owner, 'POST', `${url}/end`)
  expect((await disable()).statusCode).toBe(200)
})

it('não mistura arenas', async () => {
  const { url, schedule, otherArena, otherOwner } = await setup()
  const session = (await schedule(1)).json().scheduled[0]
  for (const [method, path, payload] of [
    ['GET', url],
    ['PATCH', url, { name: 'x' }],
    ['POST', `${url}/end`],
    ['POST', `${url}/sessions`, { weeks: 1 }],
    ['PATCH', `${url}/enrollments/1`, { status: 'ended' }],
    ['GET', `class-sessions/${session.id}`],
    ['PUT', `class-sessions/${session.id}/attendance`, [{ studentId: 1, status: 'present' }]],
  ] as const) {
    const response = await app.inject({
      method,
      url: `/arenas/${otherArena.id}/${path}`,
      headers: otherOwner.headers,
      payload,
    })
    expect(response.statusCode).toBe(404)
  }
})

it('o aluno vê as próprias aulas, a presença e o nível, e nada dos outros', async () => {
  const { request, schedule, enroll, addStudent, moveTo, teacher, customer, owner, arena, group } =
    await setup()
  const mine = await addStudent('Ana', { userId: customer.id })
  const other = await addStudent('Bia')
  const { bookingId } = (await schedule(2)).json().scheduled[0]
  await enroll(mine)
  await enroll(other)
  const see = (person: Person | null, path = '') =>
    app.inject({ url: `/learning${path}`, headers: person?.headers })

  expect((await see(null)).statusCode).toBe(401)
  const learning = await see(customer)
  expect(learning.json()).toEqual([
    {
      studentId: mine,
      arena: {
        id: arena.id,
        name: 'Arena A',
        timezone: 'America/Sao_Paulo',
        status: 'approved',
      },
      levels: [{ sportName: 'Beach tennis', level: 2 }],
      classGroups: [
        {
          id: group.id,
          name: 'Iniciantes',
          sportName: 'Beach tennis',
          teacherName: 'professora',
          courtName: 'Areia 1',
          weekday,
          startsAt: '18:00',
          durationMinutes: 60,
          enrollmentStatus: 'active',
        },
      ],
    },
  ])
  const upcoming = (await see(customer, '/lessons')).json()
  expect(upcoming).toMatchObject([
    { startsAt: startOf(0), status: 'scheduled', attendance: 'expected' },
    { startsAt: startOf(1), status: 'scheduled', attendance: 'expected' },
  ])
  expect((await see(customer, '/lessons?when=past')).json()).toEqual([])

  const { sessionId } = upcoming[0]
  await moveTo(bookingId, Date.now() - 2 * HOUR)
  await request(teacher, 'PUT', `class-sessions/${sessionId}/attendance`, [
    { studentId: mine, status: 'present' },
    { studentId: other, status: 'absent' },
  ])
  const past = await see(customer, '/lessons?when=past')
  expect(past.json()).toMatchObject([{ sessionId, status: 'done', attendance: 'present' }])
  expect((await see(customer, '/lessons')).json()).toHaveLength(1)
  for (const path of ['', '/lessons', '/lessons?when=past']) {
    expect((await see(customer, path)).body).not.toContain('Bia')
    expect((await see(owner, path)).json()).toEqual([])
  }

  // Quem deixou a arena guarda o histórico.
  await request(owner, 'PATCH', `students/${mine}`, { active: false })
  expect((await see(customer)).json()).toEqual([])
  expect((await see(customer, '/lessons')).json()).toEqual([])
  expect((await see(customer, '/lessons?when=past')).json()).toHaveLength(1)
})
