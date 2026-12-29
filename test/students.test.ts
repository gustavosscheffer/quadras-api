import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { arenas, students, teacherStudents } from '../src/db/schema.ts'
import { setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, ...add } = await setupApp()

type Person = { headers: { authorization: string } }
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

/** As duas arenas de sempre, com dois professores na primeira. */
async function setup() {
  const fixture = await createFixture()
  const { arena, owner } = fixture
  const base = `/arenas/${arena.id}`
  const request = (person: Person | null, method: Method, path: string, payload?: object) =>
    app.inject({ method, url: `${base}/${path}`, headers: person?.headers, payload })

  const addTeacher = async (name: string) => {
    const user = await createUser(name)
    return { ...user, teacherId: await add.addTeacher(arena.id, user.id) }
  }
  /** Grava o aluno e o devolve como a equipe o vê. */
  const addStudent = async (values: Omit<Parameters<typeof add.addStudent>[0], 'arenaId'>) => {
    const id = await add.addStudent({ arenaId: arena.id, ...values })
    return (await request(owner, 'GET', `students/${id}`)).json()
  }
  return {
    ...fixture,
    request,
    addStudent,
    teacher: await addTeacher('professora'),
    otherTeacher: await addTeacher('professor'),
    reception: await createUser('recepcao', { arenaId: arena.id, role: 'reception' }),
  }
}

it('nome, telefone e nascimento vêm da conta, e a data só aparece para a equipe', async () => {
  const { request, addStudent, reception, sport, teacher, customer } = await setup()
  const student = await addStudent({
    name: 'nome antigo',
    phone: '+551134567890',
    userId: customer.id,
    levels: [{ sportId: sport.id, level: 2 }],
    teacherId: teacher.teacherId,
  })
  const url = `students/${student.id}`
  expect((await request(reception, 'GET', url)).json()).toEqual({
    id: expect.any(Number),
    name: 'cliente',
    // Enquanto a conta não tem telefone, vale o que a arena anotou.
    phone: '+551134567890',
    birthDate: null,
    accountEmail: customer.email,
    acceptsInvites: true,
    active: true,
    levels: [{ sportId: sport.id, sportName: 'Beach tennis', level: 2 }],
    teachers: [{ id: teacher.teacherId, name: 'professora', since: expect.any(String) }],
  })

  const mine = { name: 'Ana Lima', phone: '11987654321', birthDate: '2015-08-10' }
  await app.inject({ method: 'PATCH', url: '/auth/me', headers: customer.headers, payload: mine })
  const expected = { name: 'Ana Lima', phone: '+5511987654321', birthDate: '2015-08-10' }
  expect((await request(reception, 'GET', url)).json()).toMatchObject(expected)
  expect((await request(reception, 'GET', 'students?name=lima')).json()).toHaveLength(1)

  for (const path of ['students', url]) {
    const seen = await request(teacher, 'GET', path)
    expect(seen.body).toContain('+5511987654321')
    expect(seen.body).not.toContain('birthDate')
  }
  // Quem muda o nível recebe o aluno de volta, e também não pode ver a data.
  const levels = await request(teacher, 'PUT', `${url}/levels`, [])
  expect(levels.json()).not.toHaveProperty('birthDate')
})

it('o professor vê só os alunos dele, sem os dados que são da equipe', async () => {
  const { request, addStudent, teacher, otherTeacher, customer } = await setup()
  const mine = await addStudent({
    name: 'Ana',
    phone: '+5511987654321',
    userId: customer.id,
    teacherId: teacher.teacherId,
  })
  const other = await addStudent({ name: 'Bia', teacherId: otherTeacher.teacherId })
  await addStudent({ name: 'Caio' })

  const { accountEmail: _email, birthDate: _birth, teachers: _teachers, ...visible } = mine
  expect((await request(teacher, 'GET', 'students')).json()).toEqual([visible])
  // Filtrar por outro professor não abre os alunos dele.
  const peek = await request(teacher, 'GET', `students?teacherId=${otherTeacher.teacherId}`)
  expect(peek.json()).toEqual([])

  for (const [method, path, payload] of [
    ['GET', `students/${other.id}`],
    ['PUT', `students/${other.id}/levels`, []],
    ['PUT', `students/${other.id}/notes`, { notes: 'x' }],
  ] as const) {
    const denied = await request(teacher, method, path, payload)
    expect(denied.statusCode).toBe(404)
    expect(denied.json().code).toBe('STUDENT_NOT_FOUND')
  }
})

it('o professor não corrige e não vincula alunos', async () => {
  const { request, addStudent, teacher } = await setup()
  const mine = await addStudent({ name: 'Ana', teacherId: teacher.teacherId })
  const link = `students/${mine.id}/teachers/${teacher.teacherId}`
  const responses = await Promise.all([
    request(teacher, 'PATCH', `students/${mine.id}`, { active: false }),
    request(teacher, 'PUT', link),
    request(teacher, 'DELETE', link),
  ])
  expect(responses.map((r) => r.statusCode)).toEqual([403, 403, 403])
})

it('exige login, e quem é de fora ou o próprio aluno não vê a lista', async () => {
  const { request, addStudent, otherOwner, customer } = await setup()
  const student = await addStudent({ name: 'Ana', userId: customer.id })
  expect((await request(null, 'GET', 'students')).statusCode).toBe(401)
  for (const person of [otherOwner, customer]) {
    expect((await request(person, 'GET', 'students')).statusCode).toBe(403)
    expect((await request(person, 'GET', `students/${student.id}`)).statusCode).toBe(403)
  }
})

it('as observações só aparecem para o professor que escreveu', async () => {
  const { request, addStudent, owner, teacher, otherTeacher } = await setup()
  const { id } = await addStudent({ name: 'Ana', teacherId: teacher.teacherId })
  await request(owner, 'PUT', `students/${id}/teachers/${otherTeacher.teacherId}`)

  const saved = await request(teacher, 'PUT', `students/${id}/notes`, { notes: 'Dor no joelho' })
  expect(saved.json()).toEqual({ notes: 'Dor no joelho' })
  expect((await request(teacher, 'GET', `students/${id}`)).json().notes).toBe('Dor no joelho')
  expect((await request(otherTeacher, 'GET', `students/${id}`)).json().notes).toBeNull()

  const byOwner = await request(owner, 'GET', `students/${id}`)
  expect(byOwner.json()).not.toHaveProperty('notes')
  expect((await request(owner, 'PUT', `students/${id}/notes`, { notes: 'x' })).statusCode).toBe(403)
  for (const person of [owner, teacher, otherTeacher]) {
    expect((await request(person, 'GET', 'students')).body).not.toContain('joelho')
  }
})

it('o dono que dá aula vê todos os alunos e escreve só sobre os dele', async () => {
  const { request, addStudent, arena, owner } = await setup()
  const teacherId = await add.addTeacher(arena.id, owner.id)
  const mine = await addStudent({ name: 'Ana', teacherId })
  const other = await addStudent({ name: 'Bia' })
  expect((await request(owner, 'GET', 'students')).json()).toHaveLength(2)
  const notes = { notes: 'Boa de saque' }
  expect((await request(owner, 'PUT', `students/${mine.id}/notes`, notes)).statusCode).toBe(200)
  expect((await request(owner, 'GET', `students/${mine.id}`)).json().notes).toBe('Boa de saque')
  expect((await request(owner, 'PUT', `students/${other.id}/notes`, notes)).statusCode).toBe(404)
})

it('encerrar o vínculo tira o acesso, e refazer devolve as observações', async () => {
  const { request, addStudent, owner, teacher } = await setup()
  const { id } = await addStudent({ name: 'Ana', teacherId: teacher.teacherId })
  const link = `students/${id}/teachers/${teacher.teacherId}`
  await request(teacher, 'PUT', `students/${id}/notes`, { notes: 'Canhota' })
  await db.update(teacherStudents).set({ since: '2026-01-05' })

  // Repetir um vínculo que já existe não muda a data dele.
  const repeated = await request(owner, 'PUT', link)
  expect(repeated.json().teachers).toMatchObject([{ since: '2026-01-05' }])

  expect((await request(owner, 'DELETE', link)).statusCode).toBe(204)
  expect((await request(teacher, 'GET', `students/${id}`)).statusCode).toBe(404)
  expect((await request(owner, 'GET', `students/${id}`)).json().teachers).toEqual([])
  const again = await request(owner, 'DELETE', link)
  expect(again.statusCode).toBe(404)
  expect(again.json().code).toBe('LINK_NOT_FOUND')

  const back = await request(owner, 'PUT', link)
  expect(back.json().teachers[0].since).not.toBe('2026-01-05')
  expect((await request(teacher, 'GET', `students/${id}`)).json().notes).toBe('Canhota')
})

it('professor desativado perde o acesso e não recebe alunos', async () => {
  const { request, addStudent, owner, teacher } = await setup()
  const { id } = await addStudent({ name: 'Ana', teacherId: teacher.teacherId })
  const other = await addStudent({ name: 'Bia' })
  await request(owner, 'PATCH', `teachers/${teacher.teacherId}`, { active: false })

  expect((await request(teacher, 'GET', 'students')).statusCode).toBe(403)
  expect((await request(teacher, 'GET', `students/${id}`)).statusCode).toBe(403)
  expect((await request(owner, 'GET', `students/${id}`)).json().teachers).toEqual([])
  const link = await request(owner, 'PUT', `students/${other.id}/teachers/${teacher.teacherId}`)
  expect(link.statusCode).toBe(409)
  expect(link.json().code).toBe('TEACHER_INACTIVE')

  await request(owner, 'PATCH', `teachers/${teacher.teacherId}`, { active: true })
  expect((await request(teacher, 'GET', 'students')).json()).toHaveLength(1)
})

it('o aluno desativado some até ser reativado, e sem conta ele não volta', async () => {
  const { request, addStudent, reception, teacher, customer } = await setup()
  const student = await addStudent({
    name: 'Ana',
    userId: customer.id,
    teacherId: teacher.teacherId,
  })
  const url = `students/${student.id}`
  await request(reception, 'PATCH', url, { active: false })
  expect((await request(reception, 'GET', 'students')).json()).toEqual([])
  const all = 'students?includeInactive=true'
  expect((await request(reception, 'GET', all)).json()).toHaveLength(1)
  expect((await request(teacher, 'GET', all)).json()).toEqual([])
  expect((await request(teacher, 'GET', url)).statusCode).toBe(404)
  const notes = await request(teacher, 'PUT', `${url}/notes`, { notes: 'x' })
  expect(notes.statusCode).toBe(404)

  await request(reception, 'PATCH', url, { active: true })
  expect((await request(teacher, 'GET', url)).statusCode).toBe(200)
  expect((await request(reception, 'PATCH', url, {})).statusCode).toBe(400)

  const old = await addStudent({ name: 'Bia', active: false })
  const refused = await request(reception, 'PATCH', `students/${old.id}`, { active: true })
  expect(refused.statusCode).toBe(409)
  expect(refused.json().code).toBe('STUDENT_WITHOUT_ACCOUNT')
  const [kept] = await db.select().from(students).where(eq(students.id, old.id))
  expect(kept?.active).toBe(false)
})

it('o professor muda o nível do aluno dele, e trocas simultâneas não se misturam', async () => {
  const { request, addStudent, teacher, owner, sport } = await setup()
  const { id } = await addStudent({
    name: 'Ana',
    levels: [{ sportId: sport.id, level: 1 }],
    teacherId: teacher.teacherId,
  })
  const url = `students/${id}/levels`
  const changed = await request(teacher, 'PUT', url, [{ sportId: sport.id, level: 3 }])
  expect(changed.json().levels).toMatchObject([{ level: 3 }])

  const responses = await Promise.all(
    [1, 2, 3, 4, 5].map((level) => request(owner, 'PUT', url, [{ sportId: sport.id, level }])),
  )
  expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200])
  expect((await request(teacher, 'PUT', url, [])).json().levels).toEqual([])

  const unknown = await request(owner, 'PUT', url, [{ sportId: 999, level: 1 }])
  expect(unknown.statusCode).toBe(422)
  expect(unknown.json().code).toBe('SPORT_NOT_FOUND')
  for (const levels of [
    [{ sportId: sport.id, level: 6 }],
    [
      { sportId: sport.id, level: 1 },
      { sportId: sport.id, level: 2 },
    ],
  ]) {
    expect((await request(owner, 'PUT', url, levels)).statusCode).toBe(400)
  }
})

it('não mistura arenas: aluno e professor de fora respondem 404', async () => {
  const { request, addStudent, otherArena, owner, teacher } = await setup()
  const outsider = { id: await add.addStudent({ arenaId: otherArena.id, name: 'Zeca' }) }
  const guest = await createUser('visitante')
  const outsideTeacher = { id: await add.addTeacher(otherArena.id, guest.id) }
  const mine = await addStudent({ name: 'Ana' })

  for (const [method, path, payload] of [
    ['GET', `students/${outsider.id}`],
    ['PATCH', `students/${outsider.id}`, { active: false }],
    ['PUT', `students/${outsider.id}/levels`, []],
    ['PUT', `students/${outsider.id}/teachers/${teacher.teacherId}`],
    ['PUT', `students/${mine.id}/teachers/${outsideTeacher.id}`],
    ['DELETE', `students/${mine.id}/teachers/${outsideTeacher.id}`],
  ] as const) {
    expect((await request(owner, method, path, payload)).statusCode).toBe(404)
  }
  const [untouched] = await db.select().from(students).where(eq(students.id, outsider.id))
  expect(untouched?.active).toBe(true)
})

it('busca sem acento e divide em páginas de 50', async () => {
  const { request, addStudent, arena, owner } = await setup()
  await addStudent({ name: 'Zoé Araújo' })
  await db
    .insert(students)
    .values(Array.from({ length: 50 }, (_, i) => ({ arenaId: arena.id, name: `Aluno ${i}` })))
  expect((await request(owner, 'GET', 'students?name=ARAUJO')).json()).toHaveLength(1)
  expect((await request(owner, 'GET', 'students')).json()).toHaveLength(50)
  const second = await request(owner, 'GET', 'students?page=2')
  expect(second.json()).toMatchObject([{ name: 'Zoé Araújo' }])
})

it('com a arena suspensa, equipe e professor continuam vendo os alunos', async () => {
  const { request, addStudent, arena, owner, teacher, customer } = await setup()
  await addStudent({ name: 'Ana', teacherId: teacher.teacherId })
  await db
    .update(arenas)
    .set({ status: 'suspended', suspendedAt: new Date(), suspensionReason: 'teste' })
    .where(eq(arenas.id, arena.id))
  for (const person of [owner, teacher]) {
    expect((await request(person, 'GET', 'students')).json()).toHaveLength(1)
  }
  expect((await request(customer, 'GET', 'students')).statusCode).toBe(404)
})
