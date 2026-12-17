import { redirect } from 'next/navigation'

import { checkIsAdmin } from '@/modules/admin'
import { getPromoCodesForAdmin } from '@/modules/promo-codes'
import { PromoCodesAdmin } from '@/modules/promo-codes/components/PromoCodesAdmin'

export default async function AdminPromoCodesPage() {
  if (!await checkIsAdmin()) redirect('/')
  const rows = await getPromoCodesForAdmin()
  return <PromoCodesAdmin rows={rows} />
}
