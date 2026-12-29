-- Sessões de login. O token só existe no cliente: aqui fica o SHA-256 dele, para
-- que uma cópia do banco não sirva para entrar na conta de ninguém.
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
