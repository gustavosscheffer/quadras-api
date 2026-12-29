-- As tabelas de turmas, matrículas, aulas e presença existem desde a primeira migration. Aqui
-- entram os avisos e os índices das consultas que as rotas passaram a fazer.
ALTER TYPE notification_kind ADD VALUE 'class_canceled';
ALTER TYPE notification_kind ADD VALUE 'class_group_ended';

CREATE INDEX class_groups_arena_idx ON class_groups (arena_id);
CREATE INDEX class_groups_teacher_idx ON class_groups (teacher_id);
CREATE INDEX class_sessions_group_idx ON class_sessions (class_group_id);
-- A agenda da arena, por intervalo de datas.
CREATE INDEX class_sessions_period_idx ON class_sessions USING gist (arena_id, period);
CREATE INDEX enrollments_student_idx ON enrollments (student_id);
