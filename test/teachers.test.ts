import { expect, it } from 'vitest'
import { setupApp } from './helpers.ts'

const { app, createFixture, createUser, addTeacher } = await setupApp()

type Person = { headers: { authorization: string } }
type Method = 'GET' | 'POST' | 'PATCH'

const request = (person: Person | null, method: Method, url: string, payload?: object) =>
  app.inject({ method, url, headers: person?.headers, payload })

it('o dono desativa e reativa um professor', async () => {
  const { arena, owner } = await createFixture()
  const teacher = await createUser('professora')
  const url = `/arenas/${arena.id}/teachers`

  const id = await addTeacher(arena.id, teacher.id)
  const added = { id, name: 'professora', email: teacher.email, bio: null, active: true }
  expect((await request(owner, 'GET', url)).json()).toEqual([added])

  const one = `${url}/${id}`
  const disabled = await request(owner, 'PATCH', one, { active: false })
  expect(disabled.json()).toEqual({ ...added, active: false })
  expect((await request(owner, 'GET', url)).json()).toEqual([])
  expect((await request(owner, 'GET', `${url}?includeInactive=true`)).json()).toHaveLength(1)

  expect((await request(owner, 'PATCH', one, { active: true })).json()).toEqual(added)
})

it('a mesma pessoa dá aula em duas arenas, e sair de uma não muda a outra', async () => {
  const { arena, otherArena, owner } = await createFixture()
  const teacher = await createUser('professora')
  const here = await addTeacher(arena.id, teacher.id)
  expect(await addTeacher(otherArena.id, teacher.id)).toBe(here)

  await request(owner, 'PATCH', `/arenas/${arena.id}/teachers/${here}`, { active: false })
  const mine = await request(teacher, 'GET', '/teaching')
  expect(mine.json()).toEqual({
    teacherId: here,
    bio: null,
    arenas: [
      { id: otherArena.id, name: 'Arena B', timezone: 'America/Sao_Paulo', status: 'approved' },
    ],
  })
})

it('só o próprio professor escreve a apresentação', async () => {
  const { arena, owner, customer } = await createFixture()
  const teacher = await createUser('professora')
  await addTeacher(arena.id, teacher.id)

  const changed = await request(teacher, 'PATCH', '/teaching', { bio: 'Dou aula há 10 anos.' })
  expect(changed.json().bio).toBe('Dou aula há 10 anos.')
  const listed = await request(owner, 'GET', `/arenas/${arena.id}/teachers`)
  expect(listed.json()[0].bio).toBe('Dou aula há 10 anos.')

  for (const method of ['GET', 'PATCH'] as const) {
    const denied = await request(
      customer,
      method,
      '/teaching',
      method === 'PATCH' ? { bio: 'x' } : undefined,
    )
    expect(denied.statusCode).toBe(404)
    expect(denied.json().code).toBe('TEACHER_NOT_FOUND')
  }
})

it('recepção vê os professores mas não os muda, e quem é de fora não vê', async () => {
  const { arena, otherOwner, customer } = await createFixture()
  const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
  const teacher = await createUser('professora')
  const url = `/arenas/${arena.id}/teachers`
  const id = await addTeacher(arena.id, teacher.id)

  expect((await request(reception, 'GET', url)).json()).toHaveLength(1)
  const byReception = await request(reception, 'PATCH', `${url}/${id}`, { active: false })
  expect(byReception.statusCode).toBe(403)
  expect((await request(null, 'GET', url)).statusCode).toBe(401)
  // Ser professor não é ser da equipe.
  for (const person of [teacher, customer, otherOwner]) {
    expect((await request(person, 'GET', url)).statusCode).toBe(403)
    const change = await request(person, 'PATCH', `${url}/${id}`, { active: false })
    expect(change.statusCode).toBe(403)
  }
})

it('não alcança professor de outra arena', async () => {
  const { arena, otherArena, owner } = await createFixture()
  const teacher = await createUser('professora')
  const id = await addTeacher(otherArena.id, teacher.id)
  const url = `/arenas/${arena.id}/teachers/${id}`
  const outsider = await request(owner, 'PATCH', url, { active: false })
  expect(outsider.statusCode).toBe(404)
  expect(outsider.json().code).toBe('TEACHER_NOT_FOUND')
})
