import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import type { Db } from '../../db/client.ts'
import { attendances, classGroups, classSessions, enrollments } from '../../db/schema.ts'
import { arenaToday } from '../students/routes.ts'

type Tx = Pick<Db, 'select' | 'update' | 'delete' | 'execute'>

/**
 * Acerta a lista de cada aula futura com as matrículas ativas. Chame sempre que uma matrícula
 * ou a agenda mudar, com a turma travada. Só mexe em quem é aluno fixo e ainda é esperado:
 * presença marcada, reposição e convite ficam como estão.
 */
export async function syncAttendances(tx: Tx, classGroupId: number) {
  await tx.execute(sql`
    INSERT INTO ${attendances} (arena_id, session_id, student_id, origin)
    SELECT ${classSessions.arenaId}, ${classSessions.id}, ${enrollments.studentId}, 'enrollment'
    FROM ${classSessions}
    JOIN ${enrollments} ON ${enrollments.classGroupId} = ${classSessions.classGroupId}
    WHERE ${classSessions.classGroupId} = ${classGroupId}
      AND ${classSessions.status} = 'scheduled'
      AND upper(${classSessions.period}) > now()
      AND ${enrollments.status} = 'active'
    ON CONFLICT DO NOTHING`)
  await tx.execute(sql`
    DELETE FROM ${attendances} USING ${classSessions}
    WHERE ${classSessions.id} = ${attendances.sessionId}
      AND ${classSessions.classGroupId} = ${classGroupId}
      AND lower(${classSessions.period}) > now()
      AND ${attendances.origin} = 'enrollment'
      AND ${attendances.status} = 'expected'
      AND NOT EXISTS (
        SELECT FROM ${enrollments}
        WHERE ${enrollments.classGroupId} = ${classGroupId}
          AND ${enrollments.studentId} = ${attendances.studentId}
          AND ${enrollments.status} = 'active'
      )`)
}

/** Tira o aluno de todas as turmas, quando ele deixa a arena. */
export async function endEnrollments(tx: Tx, arenaId: number, studentId: number) {
  const isCurrent = and(
    eq(enrollments.arenaId, arenaId),
    eq(enrollments.studentId, studentId),
    ne(enrollments.status, 'ended'),
  )
  const groups = await tx
    .select({ id: classGroups.id })
    .from(classGroups)
    .where(
      inArray(
        classGroups.id,
        tx.select({ id: enrollments.classGroupId }).from(enrollments).where(isCurrent),
      ),
    )
    .orderBy(asc(classGroups.id))
    .for('no key update')
  await tx
    .update(enrollments)
    .set({ status: 'ended', endedOn: arenaToday(arenaId) })
    .where(isCurrent)
  for (const group of groups) await syncAttendances(tx, group.id)
}
