import { z } from 'zod'

// Dados pessoais de contas, alunos e arenas. Telefone e documento entram com ou sem pontuação e
// são guardados sem ela.

/** Telefone com DDD, ou internacional com `+`. Sai como `+5511987654321`. */
export const phone = z
  .string()
  .trim()
  .max(30)
  .regex(/^\+?[\d\s().-]+$/)
  .transform((text, context) => {
    const digits = text.replace(/\D/g, '')
    const isForeign = text.startsWith('+') && !digits.startsWith('55')
    if (isForeign && /^[1-9]\d{7,14}$/.test(digits)) return `+${digits}`

    // DDD, e celular de 9 dígitos ou fixo de 8.
    const brazilian = /^(?:55)?([1-9]{2}(?:9\d{8}|[2-5]\d{7}))$/.exec(digits)
    if (!isForeign && brazilian) return `+55${brazilian[1]}`
    context.addIssue({ code: 'custom', message: 'Telefone inválido. Informe com o DDD.' })
    return z.NEVER
  })
  .describe('Com DDD, como (11) 98765-4321. De outro país, comece com + e o código do país')

/** Data de nascimento. Não há regra por idade: só recusa o que é erro de digitação. */
export const birthDate = z.iso
  .date()
  .refine(
    (date) => date >= '1900-01-01' && date <= new Date().toISOString().slice(0, 10),
    'Data de nascimento inválida.',
  )
  .describe('No formato AAAA-MM-DD')

/** CPF ou CNPJ. Confere os dígitos, o que pega erro de digitação mas não prova que existe. */
export const cpfOrCnpj = z
  .string()
  .trim()
  .max(20)
  .transform((text, context) => {
    const document = text.replace(/[\s./-]/g, '').toUpperCase()
    if (isCpf(document) || isCnpj(document)) return document
    context.addIssue({ code: 'custom', message: 'CPF ou CNPJ inválido.' })
    return z.NEVER
  })
  .describe('CNPJ da arena ou CPF do responsável, com ou sem pontuação')

// biome-ignore format: uma sigla por linha não ajuda a ler
const states = [
  'AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MG', 'MS', 'MT', 'PA',
  'PB', 'PE', 'PI', 'PR', 'RJ', 'RN', 'RO', 'RR', 'RS', 'SC', 'SE', 'SP', 'TO',
] as const

export const state = z
  .string()
  .trim()
  .toUpperCase()
  .pipe(z.enum(states))
  .describe('Sigla do estado, como SP')

/** Todos os caracteres iguais passam na conta dos dígitos, mas não são documentos. */
const isRepeated = (document: string) => new Set(document).size === 1

function isCpf(document: string) {
  if (!/^\d{11}$/.test(document) || isRepeated(document)) return false
  return endsWithCheckDigits(document, (position) => position + 2)
}

function isCnpj(document: string) {
  // Desde julho de 2026, os 12 primeiros caracteres podem ter letras.
  if (!/^[\dA-Z]{12}\d{2}$/.test(document) || isRepeated(document)) return false
  return endsWithCheckDigits(document, (position) => (position % 8) + 2)
}

/** Módulo 11 da Receita. `weight` recebe a posição contada da direita para a esquerda. */
function endsWithCheckDigits(document: string, weight: (position: number) => number) {
  const checkDigit = (text: string) => {
    // O valor de cada caractere é o código ASCII menos 48: '0' vale 0 e 'A' vale 17.
    const values = [...text].reverse().map((char) => char.charCodeAt(0) - 48)
    const rest = values.reduce((sum, value, i) => sum + value * weight(i), 0) % 11
    return rest < 2 ? 0 : 11 - rest
  }
  return [-2, -1].every((end) => checkDigit(document.slice(0, end)) === Number(document.at(end)))
}
