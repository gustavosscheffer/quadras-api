import { buildApp } from './app.ts'
import { createDb } from './db/client.ts'
import { createSendEmail } from './email.ts'
import { env } from './env.ts'

const { db, close } = createDb(env.DATABASE_URL)
const app = await buildApp({
  db,
  sendEmail: createSendEmail({ url: env.SMTP_URL, from: env.EMAIL_FROM }),
  logLevel: env.LOG_LEVEL,
  trustProxy: env.TRUST_PROXY,
  cronSecret: env.CRON_SECRET,
})
app.addHook('onClose', close)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => app.close())
}

await app.listen({ port: env.PORT })
