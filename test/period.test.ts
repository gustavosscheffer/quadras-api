import { expect, it } from 'vitest'
import { formatPeriod, parsePeriod } from '../src/db/period.ts'

it('lê o formato do Postgres respeitando o fuso', () => {
  const period = parsePeriod('["2027-01-05 18:00:00-03","2027-01-05 19:30:00-03")')
  expect(period.start.toISOString()).toBe('2027-01-05T21:00:00.000Z')
  expect(period.end.toISOString()).toBe('2027-01-05T22:30:00.000Z')
  expect(parsePeriod(formatPeriod(period))).toEqual(period)
})
