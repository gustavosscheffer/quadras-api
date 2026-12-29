import { customType } from 'drizzle-orm/pg-core'

export type Period = { start: Date; end: Date }

export function formatPeriod({ start, end }: Period): string {
  return `[${start.toISOString()},${end.toISOString()})`
}

export function parsePeriod(value: string): Period {
  const match = /^\["?([^",]+)"?,"?([^",)]+)"?\)$/.exec(value)
  if (!match?.[1] || !match[2]) throw new Error(`Período inválido: ${value}`)
  return { start: parseTimestamp(match[1]), end: parseTimestamp(match[2]) }
}

// O Postgres devolve "2027-01-05 18:00:00-03"; o formato ISO exige "T" e "-03:00".
function parseTimestamp(value: string): Date {
  return new Date(value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'))
}

/** Coluna tstzrange no formato [início, fim). */
export const period = customType<{ data: Period; driverData: string }>({
  dataType: () => 'tstzrange',
  toDriver: formatPeriod,
  fromDriver: parsePeriod,
})
