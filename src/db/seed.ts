import { eq } from 'drizzle-orm'
import { hashPassword } from '../auth.ts'
import { env } from '../env.ts'
import { createDb } from './client.ts'
import { arenaMembers, arenas, courtSports, courts, sports, users } from './schema.ts'

const { db, close } = createDb(env.DATABASE_URL)

// Conta de exemplo, só para desenvolvimento.
const owner = { email: 'dona@exemplo.com', password: 'quadras123' }

const created = await db.transaction(async (tx) => {
  const [arena] = await tx
    .insert(arenas)
    .values({ name: 'Arena Exemplo', slug: 'arena-exemplo' })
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
    emailVerifiedAt: new Date(),
    passwordHash: await hashPassword(owner.password),
  })
  .onConflictDoNothing()
  .returning()
if (user)
  await db.insert(arenaMembers).values({ arenaId: arena.id, userId: user.id, role: 'owner' })

await close()
console.log(created ? 'Dados de exemplo criados.' : 'Os dados de exemplo já existiam.')
console.log(`Conta da dona da arena: ${owner.email} / ${owner.password}`)
