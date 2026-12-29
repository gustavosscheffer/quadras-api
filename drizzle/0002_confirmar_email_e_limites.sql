ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
-- As contas que já existem continuam funcionando sem confirmar nada.
UPDATE users SET email_verified_at = now();

-- Código de confirmação em aberto, no máximo um por conta. Pedir outro substitui o anterior.
CREATE TABLE email_codes (
  user_id    bigint PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  code_hash  text NOT NULL,
  attempts   smallint NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL
);

-- Contadores de tentativas. Ficam no banco para valer entre processos e reinícios.
CREATE TABLE rate_limits (
  key       text PRIMARY KEY,
  hits      integer NOT NULL,
  resets_at timestamptz NOT NULL
);
CREATE INDEX rate_limits_resets_at_idx ON rate_limits (resets_at);
