import { type SQLWrapper, sql } from 'drizzle-orm'

/** Texto sem acento e em minúsculas, para "sao paulo" encontrar "São Paulo". */
export function plain(text: SQLWrapper | string) {
  return sql`lower(regexp_replace(normalize(${text}::text, NFD), '[\\u0300-\\u036f]', '', 'g'))`
}
