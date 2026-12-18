import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const redeem = vi.hoisted(() => vi.fn())
vi.mock('@/modules/promo-codes/actions', () => ({ redeemPromoCode: redeem }))
vi.mock('@/modules/shop/hooks/useBalance', () => ({ useBalance: vi.fn(), BALANCE_POLL_INTERVAL: 0 }))

import { PromoCodeBanner } from '@/modules/promo-codes/components/PromoCodeBanner'

import type { ReactElement } from 'react'
import type { PromoCodeStatus } from '@/modules/promo-codes'

const REDEMPTION = { coins: 50, redeemed_at: '2026-12-17T07:33:47+00:00' }
const STATUS: PromoCodeStatus = { rewardCoins: 50 }

function renderBanner(status: PromoCodeStatus | null) {
  const client = new QueryClient()
  for (const key of ['balance', 'transactions']) client.setQueryData([key], 'before')
  const wrap = (node: ReactElement) => <QueryClientProvider client={client}>{node}</QueryClientProvider>
  const view = render(wrap(<PromoCodeBanner status={status} />))
  return { client, rerender: (next: PromoCodeStatus | null) => view.rerender(wrap(<PromoCodeBanner status={next} />)) }
}

function submit(code: string) {
  fireEvent.change(screen.getByLabelText('Промокод'), { target: { value: code } })
  fireEvent.click(screen.getByRole('button', { name: 'Активировать' }))
}

beforeEach(() => redeem.mockReset())
afterEach(cleanup)

it('ничего не показывает вне 30-дневного окна или после активации', () => {
  const { container } = render(<QueryClientProvider client={new QueryClient()}><PromoCodeBanner status={null} /></QueryClientProvider>)
  expect(container.innerHTML).toBe('')
})

it('показывает ошибку сервера и убирает её при повторном вводе', async () => {
  redeem.mockResolvedValue({ success: false, error: 'Этот промокод выдан другому сотруднику' })
  const { client } = renderBanner(STATUS)
  submit('wrong')

  expect((await screen.findByRole('alert')).textContent).toBe('Этот промокод выдан другому сотруднику')
  expect(client.getQueryState(['balance'])?.isInvalidated).toBe(false)

  fireEvent.change(screen.getByLabelText('Промокод'), { target: { value: 'next' } })
  await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

it('после активации показывает успех, даже когда сервер уже скрыл баннер, и закрывается', async () => {
  redeem.mockResolvedValue({ success: true, data: REDEMPTION })
  const { client, rerender } = renderBanner(STATUS)
  submit('CODE')

  expect(await screen.findByText(/Промокод активирован/)).toBeTruthy()
  expect(redeem.mock.calls[0][0]).toEqual({ code: 'CODE' })
  expect(screen.queryByLabelText('Промокод')).toBeNull()
  expect(client.getQueryState(['balance'])?.isInvalidated).toBe(true)
  expect(client.getQueryState(['transactions'])?.isInvalidated).toBe(true)

  rerender(null)
  expect(screen.getByText(/Промокод активирован/)).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }))
  expect(screen.queryByText(/Промокод активирован/)).toBeNull()
})
