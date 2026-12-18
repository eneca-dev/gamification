'use client'

import { createCacheMutation, queryKeys } from '@/modules/cache'

import { redeemPromoCode } from '../actions'

export const useRedeemPromoCode = createCacheMutation({
  mutationFn: redeemPromoCode,
  invalidateKeys: [queryKeys.balance.all, queryKeys.transactions.all],
})
