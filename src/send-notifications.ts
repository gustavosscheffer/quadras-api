// Envia os avisos por e-mail, separado da API: `pnpm notifications` fica rodando, e
// `pnpm notifications --once` envia o que está pendente e termina.
import { setTimeout as sleep } from 'node:timers/promises'
import { createDb } from './db/client.ts'
import { createSendEmail } from './email.ts'
import { env } from './env.ts'
import { sendNotifications } from './modules/notifications/send.ts'

const INTERVAL_MS = 10_000

const once = process.argv.includes('--once')
const stop = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  // Termina o envio que está no meio, para ele não sair repetido depois.
  process.once(signal, () => stop.abort())
}

const { db, close } = createDb(env.DATABASE_URL)
const sendEmail = createSendEmail({ url: env.SMTP_URL, from: env.EMAIL_FROM })

async function run() {
  const { sent, failed } = await sendNotifications(db, sendEmail, {
    shouldStop: () => stop.signal.aborted,
  })
  if (sent > 0 || failed > 0 || once) console.log(`Avisos: ${sent} enviados, ${failed} falharam.`)
}

if (once) {
  await run()
} else {
  console.log('Enviando avisos. Para parar, use Ctrl+C.')
  while (!stop.signal.aborted) {
    // O banco pode cair e voltar. O processo continua e tenta de novo.
    await run().catch((error) => console.error(error))
    await sleep(INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => {})
  }
}
await close()
