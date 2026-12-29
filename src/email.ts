import nodemailer from 'nodemailer'

export type Email = { to: string; subject: string; text: string }
export type SendEmail = (email: Email) => Promise<void>

/** Envia por SMTP, que todo serviço de e-mail oferece. Sem `url`, mostra no terminal. */
export function createSendEmail({ url, from }: { url?: string; from: string }): SendEmail {
  if (!url) {
    return async ({ to, subject, text }) => {
      console.log(`\nE-mail não enviado (sem SMTP_URL)\nPara: ${to}\n${subject}\n\n${text}\n`)
    }
  }
  // Quem se cadastra espera a resposta: melhor falhar logo do que nos 2 minutos padrão.
  const transport = nodemailer.createTransport({
    url,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
  })
  return async (email) => {
    await transport.sendMail({ from, ...email })
  }
}
