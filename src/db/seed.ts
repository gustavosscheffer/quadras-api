import { eq } from 'drizzle-orm'
import { hashPassword } from '../auth.ts'
import { env } from '../env.ts'
import { createDb } from './client.ts'
import {
  arenaMembers,
  arenas,
  courtSports,
  courts,
  openingHours,
  priceRules,
  sports,
  users,
} from './schema.ts'

const { db, close } = createDb(env.DATABASE_URL)

// Conta de exemplo, só para desenvolvimento.
const owner = { email: 'dona@exemplo.com', password: 'quadras123' }

const created = await db.transaction(async (tx) => {
  const [arena] = await tx
    .insert(arenas)
    .values({
      name: 'Arena Exemplo',
      slug: 'arena-exemplo',
      status: 'approved',
      address: 'Avenida Exemplo, 100, Centro',
      city: 'São Paulo',
      state: 'SP',
      phone: '+551130000000',
      document: '11222333000181',
    })
    .onConflictDoNothing()
    .returning()
  if (!arena) return false

  const sportRows = await tx
    .insert(sports)
    .values([{ name: 'Beach tennis' }, { name: 'Futevôlei' }, { name: 'Tênis' }])
    .returning()
  const courtRows = await tx
    .insert(courts)
    .values([
      { arenaId: arena.id, name: 'Areia 1' },
      { arenaId: arena.id, name: 'Areia 2', covered: true },
    ])
    .returning()

  const sandSports = sportRows.filter((s) => s.name !== 'Tênis')
  await tx
    .insert(courtSports)
    .values(courtRows.flatMap((c) => sandSports.map((s) => ({ courtId: c.id, sportId: s.id }))))
  return true
})

// Fora do bloco acima para também alcançar bancos criados antes de existir login.
const [arena] = await db.select().from(arenas).where(eq(arenas.slug, 'arena-exemplo'))
if (!arena) throw new Error('A arena de exemplo não foi encontrada')
const [user] = await db
  .insert(users)
  .values({
    name: 'Dona da Arena',
    email: owner.email,
    phone: '+5511900000000',
    birthDate: '1985-03-20',
    emailVerifiedAt: new Date(),
    passwordHash: await hashPassword(owner.password),
  })
  .onConflictDoNothing()
  .returning()
if (user)
  await db.insert(arenaMembers).values({ arenaId: arena.id, userId: user.id, role: 'owner' })

// Todo dia das 6h às 23h, e mais caro à noite. Não mexe no que já foi cadastrado.
const week = [0, 1, 2, 3, 4, 5, 6]
if ((await db.$count(openingHours, eq(openingHours.arenaId, arena.id))) === 0) {
  await db
    .insert(openingHours)
    .values(
      week.map((weekday) => ({ arenaId: arena.id, weekday, opensAt: '06:00', closesAt: '23:00' })),
    )
}
for (const court of await db.select().from(courts).where(eq(courts.arenaId, arena.id))) {
  if ((await db.$count(priceRules, eq(priceRules.courtId, court.id))) > 0) continue
  await db.insert(priceRules).values(
    week.flatMap((weekday) => [
      { courtId: court.id, weekday, startsAt: '06:00', endsAt: '17:00', pricePerHourCents: 8000 },
      { courtId: court.id, weekday, startsAt: '17:00', endsAt: '23:00', pricePerHourCents: 12000 },
    ]),
  )
}

await close()
console.log(created ? 'Dados de exemplo criados.' : 'Os dados de exemplo já existiam.')
console.log(`Conta da dona da arena: ${owner.email} / ${owner.password}`)
