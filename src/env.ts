import { z } from 'zod'

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3333),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.url(),
  SMTP_URL: z.url({ protocol: /^smtps?$/ }).optional(),
  EMAIL_FROM: z.string().min(1).default('Quadras <nao-responda@localhost>'),
  TRUST_PROXY: z.string().min(1).optional(),
  CRON_SECRET: z.string().min(16).optional(),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  console.error(`Variáveis de ambiente inválidas:\n${z.prettifyError(parsed.error)}`)
  process.exit(1)
}

export const env = parsed.data
