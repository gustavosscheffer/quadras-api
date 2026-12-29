-- Administrador da plataforma: aprova arenas novas. Não é papel de arena nenhuma. O primeiro
-- é criado por `pnpm db:make-admin`, direto no banco, e os outros por quem já é.
ALTER TABLE users ADD COLUMN platform_admin boolean NOT NULL DEFAULT false;

CREATE TYPE arena_status AS ENUM ('pending', 'approved', 'rejected');

-- As arenas que já existem continuam funcionando. Só as próximas nascem pendentes.
ALTER TABLE arenas ADD COLUMN status arena_status NOT NULL DEFAULT 'approved';
ALTER TABLE arenas ALTER COLUMN status SET DEFAULT 'pending';

-- Ficam vazios nas arenas criadas antes desta migration.
ALTER TABLE arenas ADD COLUMN created_by bigint REFERENCES users;
ALTER TABLE arenas ADD COLUMN reviewed_by bigint REFERENCES users;
ALTER TABLE arenas ADD COLUMN reviewed_at timestamptz;
ALTER TABLE arenas ADD COLUMN rejection_reason text;
ALTER TABLE arenas ADD CONSTRAINT arenas_review_matches_status CHECK (
  (status = 'rejected') = (rejection_reason IS NOT NULL)
  AND (status <> 'pending' OR (reviewed_by IS NULL AND reviewed_at IS NULL))
);
CREATE INDEX arenas_pending_idx ON arenas (created_at) WHERE status = 'pending';
