-- Data de nascimento. Aceita NULL porque as contas que já existem não têm. Nas novas, quem exige
-- é a API, que também recusa data futura.
ALTER TABLE users ADD COLUMN birth_date date
  CONSTRAINT users_birth_date_range CHECK (birth_date >= '1900-01-01');

-- A conta excluída continua como linha, sem os dados pessoais, porque reservas e aulas antigas
-- apontam para ela.
ALTER TABLE users ADD COLUMN deleted_at timestamptz;
ALTER TABLE users ADD CONSTRAINT users_deleted_is_blank CHECK (
  deleted_at IS NULL
  OR (phone IS NULL AND birth_date IS NULL AND email_verified_at IS NULL AND NOT platform_admin)
);

-- Troca de e-mail: o endereço novo espera aqui até a pessoa digitar o código que foi para ele.
ALTER TYPE email_code_purpose ADD VALUE 'change_email';
ALTER TABLE email_codes ADD COLUMN new_email text;
-- O valor novo do enum não pode ser usado nesta transação. A comparação como texto pode.
ALTER TABLE email_codes ADD CONSTRAINT email_codes_new_email_matches_purpose
  CHECK ((purpose::text = 'change_email') = (new_email IS NOT NULL));

-- Convite para entrar em uma arena. Só existe enquanto está aberto: aceitar, recusar ou retirar
-- apaga a linha. `invitations` é outra coisa: o convite para uma vaga em aula.
CREATE TYPE access_role AS ENUM ('owner', 'manager', 'reception', 'teacher', 'student');

CREATE TABLE access_invitations (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id   bigint NOT NULL REFERENCES arenas ON DELETE CASCADE,
  user_id    bigint NOT NULL REFERENCES users  ON DELETE CASCADE,
  role       access_role NOT NULL,
  -- Aluno cadastrado antes de a conta ser obrigatória, que o convite vai ligar à conta.
  student_id bigint,
  invited_by bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (student_id IS NULL OR role = 'student'),
  FOREIGN KEY (student_id, arena_id) REFERENCES students (id, arena_id) ON DELETE CASCADE
);
-- Um convite aberto por pessoa para a equipe, um para professor e um para aluno.
CREATE UNIQUE INDEX access_invitations_open_key ON access_invitations
  (arena_id, user_id, (CASE WHEN role IN ('teacher', 'student') THEN role ELSE 'owner' END));
CREATE UNIQUE INDEX access_invitations_student_key ON access_invitations (student_id)
  WHERE student_id IS NOT NULL;
CREATE INDEX access_invitations_user_idx ON access_invitations (user_id);

ALTER TYPE notification_kind ADD VALUE 'access_invitation';
ALTER TYPE notification_kind ADD VALUE 'access_invitation_answered';

-- "Minhas aulas" do aluno.
CREATE INDEX students_user_idx ON students (user_id) WHERE user_id IS NOT NULL;
