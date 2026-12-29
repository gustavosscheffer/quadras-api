import { expect, it } from 'vitest'
import { birthDate, cpfOrCnpj, phone, state } from '../src/contact.ts'

it('guarda o telefone no formato internacional', () => {
  for (const [typed, stored] of [
    ['(11) 98765-4321', '+5511987654321'],
    ['11 3456.7890', '+551134567890'],
    ['+55 11 98765-4321', '+5511987654321'],
    ['5511987654321', '+5511987654321'],
    // DDD 55, do Rio Grande do Sul, não é o código do país.
    ['(55) 98765-4321', '+5555987654321'],
    ['+351 912 345 678', '+351912345678'],
  ]) {
    expect(phone.parse(typed), typed).toBe(stored)
  }
})

it('recusa telefone sem DDD, incompleto ou com letras', () => {
  for (const typed of [
    '',
    '98765-4321',
    '(11) 88765-4321',
    '(01) 98765-4321',
    '+55 11 1234',
    '+0 123 456 789',
    '11 98765-4321 ramal 2',
  ]) {
    expect(phone.safeParse(typed).success, typed).toBe(false)
  }
})

it('aceita CPF e CNPJ, inclusive CNPJ com letras', () => {
  for (const [typed, stored] of [
    ['529.982.247-25', '52998224725'],
    ['11.222.333/0001-81', '11222333000181'],
    ['12.abc.345/01de-35', '12ABC34501DE35'],
  ]) {
    expect(cpfOrCnpj.parse(typed), typed).toBe(stored)
  }
})

it('recusa documento com dígito errado, repetido ou incompleto', () => {
  for (const typed of [
    '',
    '529.982.247-26',
    '111.111.111-11',
    '11.222.333/0001-82',
    '00.000.000/0000-00',
    '12.ABC.345/01DE-36',
    '5299822472',
  ]) {
    expect(cpfOrCnpj.safeParse(typed).success, typed).toBe(false)
  }
})

it('aceita data de nascimento de qualquer idade, mas não futura nem impossível', () => {
  const today = new Date().toISOString().slice(0, 10)
  for (const typed of ['1900-01-01', '1992-02-29', '2020-06-15', today]) {
    expect(birthDate.safeParse(typed).success, typed).toBe(true)
  }
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  for (const typed of ['', '1899-12-31', '2023-02-29', '15/06/1990', '1990-6-15', tomorrow]) {
    expect(birthDate.safeParse(typed).success, typed).toBe(false)
  }
})

it('aceita só siglas de estados', () => {
  expect(state.parse(' sp ')).toBe('SP')
  expect(state.safeParse('XX').success).toBe(false)
})
