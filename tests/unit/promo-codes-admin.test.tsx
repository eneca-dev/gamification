import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const actions = vi.hoisted(() => ({ issue: vi.fn(), reissue: vi.fn() }))
vi.mock('@/modules/promo-codes/actions', () => ({ issuePromoCode: actions.issue, reissuePromoCode: actions.reissue }))

import { PromoCodesAdmin } from '@/modules/promo-codes/components/PromoCodesAdmin'

import type { PromoCodeAdminRow } from '@/modules/promo-codes'

const BASE = { userName: null, issuedAt: '2026-12-10T09:00:00Z', reissuedAt: null }
const ROWS: PromoCodeAdminRow[] = [
  { ...BASE, id: 'w', email: 'w@enecagroup.com', code: 'WAIT2345', state: { kind: 'waiting' } },
  { ...BASE, id: 'a', email: 'a@enecagroup.com', code: 'ACTV2345', userName: 'Иванова Анна', state: { kind: 'active', deadline: '2026-12-24T09:00:00Z' } },
  { ...BASE, id: 'e', email: 'e@enecagroup.com', code: 'EXPR2345', state: { kind: 'expired', deadline: '2026-12-01T09:00:00Z' } },
  { ...BASE, id: 'r', email: 'r@enecagroup.com', code: 'DONE2345', state: { kind: 'redeemed', redeemedAt: '2026-12-15T09:00:00Z' } },
]

beforeEach(() => vi.resetAllMocks())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('показывает статусы и не даёт перевыпустить активированный код', () => {
  render(<PromoCodesAdmin rows={ROWS} />)

  expect(screen.getByText('Ещё нет в Worksection')).toBeTruthy()
  expect(screen.getByText('Действует до 24.12.2026')).toBeTruthy()
  expect(screen.getByText('Срок истёк 01.12.2026')).toBeTruthy()
  expect(screen.getByText('Активирован 15.12.2026')).toBeTruthy()
  expect(screen.getByText('Иванова Анна')).toBeTruthy()
  expect(screen.getAllByText('Ещё не в системе')).toHaveLength(3)
  expect(screen.getAllByRole('button', { name: /Перевыпустить/ })).toHaveLength(3)
})

it('не перевыпускает код, если админ отменил подтверждение', () => {
  vi.spyOn(window, 'confirm').mockReturnValue(false)
  render(<PromoCodesAdmin rows={ROWS} />)

  fireEvent.click(screen.getAllByRole('button', { name: /Перевыпустить/ })[0])

  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('WAIT2345'))
  expect(actions.reissue).not.toHaveBeenCalled()
})

it('перевыпускает код после подтверждения', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  actions.reissue.mockResolvedValue({ success: true, data: { code: 'NEWC2345' } })
  render(<PromoCodesAdmin rows={ROWS} />)

  fireEvent.click(screen.getAllByRole('button', { name: /Перевыпустить/ })[1])

  await vi.waitFor(() => expect(actions.reissue).toHaveBeenCalledWith({ id: 'a' }))
})

it('показывает ошибку выпуска и очищает поле после успеха', async () => {
  actions.issue.mockResolvedValueOnce({ success: false, error: 'Для этой почты код уже выпущен' })
  render(<PromoCodesAdmin rows={[]} />)
  const input = screen.getByLabelText('Почта сотрудника') as HTMLInputElement

  fireEvent.change(input, { target: { value: 'a@enecagroup.com' } })
  fireEvent.click(screen.getByRole('button', { name: 'Сгенерировать' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Для этой почты код уже выпущен')
  expect(input.value).toBe('a@enecagroup.com')

  actions.issue.mockResolvedValueOnce({ success: true, data: { code: 'NEWC2345' } })
  fireEvent.change(input, { target: { value: 'b@enecagroup.com' } })
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Сгенерировать' }))
  await vi.waitFor(() => expect(input.value).toBe(''))
  expect(actions.issue).toHaveBeenLastCalledWith({ email: 'b@enecagroup.com' })
})

it('копирует код по клику', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  render(<PromoCodesAdmin rows={ROWS} />)

  fireEvent.click(screen.getByRole('button', { name: /ACTV2345/ }))

  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('ACTV2345'))
})
