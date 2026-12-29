import { z } from 'zod'

const id = z.coerce.number().int().positive()
export const arenaParamsSchema = z.object({ arenaId: id })
export const studentParamsSchema = arenaParamsSchema.extend({ studentId: id })
export const linkParamsSchema = studentParamsSchema.extend({ teacherId: id })

const level = z.number().int().min(1).max(5).describe('1 é iniciante e 5, avançado')

export const levelsSchema = z
  .array(z.object({ sportId: z.number().int().positive().max(32_767), level }))
  .max(20)
  .refine(
    (levels) => new Set(levels.map((l) => l.sportId)).size === levels.length,
    'Cada modalidade só pode aparecer uma vez.',
  )

export const updateStudentSchema = z
  .object({
    acceptsInvites: z.boolean().describe('Se quer ser convidado para vagas em aulas'),
    active: z.boolean().describe('`false` para quem deixou a arena'),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Mande pelo menos um campo.')

export const listQuerySchema = z.object({
  name: z.string().trim().min(1).max(100).optional().describe('Parte do nome do aluno'),
  teacherId: id.optional().describe('Só os alunos deste professor'),
  includeInactive: z
    .stringbool()
    .default(false)
    .describe('`true` traz também os desativados (equipe da arena)'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
})

export const studentSchema = z.object({
  id: z.number(),
  name: z.string(),
  phone: z.string().nullable(),
  birthDate: z.iso.date().nullable().optional().describe('Só para a equipe'),
  accountEmail: z
    .string()
    .nullable()
    .optional()
    .describe('Só para a equipe. Vazio em quem foi cadastrado antes de a conta ser obrigatória'),
  acceptsInvites: z.boolean(),
  active: z.boolean(),
  levels: z.array(z.object({ sportId: z.number(), sportName: z.string(), level: z.number() })),
  teachers: z
    .array(z.object({ id: z.number(), name: z.string(), since: z.iso.date() }))
    .optional()
    .describe('Professores atuais. Só para a equipe'),
})

export const studentDetailSchema = studentSchema.extend({
  notes: z
    .string()
    .nullable()
    .optional()
    .describe('Suas observações. Só vem para o professor do aluno, que é o único que as vê'),
})
