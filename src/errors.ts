/** Erro esperado, que vira uma resposta HTTP com `code` estável para o front. */
export class AppError extends Error {
  readonly status: number
  readonly code: string
  readonly headers: Record<string, string>
  /** Campos a mais no corpo da resposta, ao lado de `code` e `message`. */
  readonly details: Record<string, unknown>

  constructor(
    status: number,
    code: string,
    message: string,
    headers: Record<string, string> = {},
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.status = status
    this.code = code
    this.headers = headers
    this.details = details
  }
}
