import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { env } from '../env.ts'
import { createDb } from './client.ts'

const { db, close } = createDb(env.DATABASE_URL)
await migrate(db, { migrationsFolder: 'drizzle' })
await close()
console.log('Migrations aplicadas.')
