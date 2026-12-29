// Cria o primeiro administrador da plataforma. Fica fora da API de propósito: só quem
// tem acesso ao banco consegue rodar.
import { env } from '../env.ts'
import { makeAdmin } from '../modules/admin/routes.ts'
import { createDb } from './client.ts'

const email = process.argv[2]?.trim()
if (!email) {
  console.error('Diga o e-mail da conta: pnpm db:make-admin voce@exemplo.com')
  process.exit(1)
}

const { db, close } = createDb(env.DATABASE_URL)
const admin = await makeAdmin(db, email)
await close()

if (!admin) {
  console.error(`Não existe conta confirmada com o e-mail ${email}. Crie a conta e confirme antes.`)
  process.exit(1)
}
console.log(`${admin.name} (${admin.email}) agora é administrador da plataforma.`)
