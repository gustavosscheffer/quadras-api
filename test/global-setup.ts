import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { createDb } from '../src/db/client.ts'

/** Recria o banco de teste do zero e aplica as migrations. */
export default async function setup() {
  const connectionString = process.env.TEST_DATABASE_URL
  if (!connectionString) throw new Error('Defina TEST_DATABASE_URL (copie .env.example para .env).')

  const url = new URL(connectionString)
  const name = url.pathname.slice(1)
  // O nome vai direto no DROP DATABASE: a regra protege o banco de desenvolvimento.
  if (!/^\w+_test$/.test(name)) throw new Error('O banco de teste precisa terminar em _test.')

  url.pathname = '/postgres'
  const admin = new pg.Client({ connectionString: url.href })
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  await admin.query(`CREATE DATABASE "${name}"`)
  await admin.end()

  const { db, close } = createDb(connectionString)
  await migrate(db, { migrationsFolder: 'drizzle' })
  await close()
}
