/**
 * Diz se o erro veio de uma constraint específica do Postgres.
 * O Drizzle embrulha o erro original em `cause`, por isso a busca em cadeia.
 */
export function violatesConstraint(error: unknown, constraint: string): boolean {
  let current = error
  while (current instanceof Error) {
    if ('constraint' in current && current.constraint === constraint) return true
    current = current.cause
  }
  return false
}
