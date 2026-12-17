import type { AchievementEntityType } from './types'

export type AchievementImageName =
  | 'revit-user' | 'revit-team' | 'revit-department'
  | 'ws-user' | 'ws-team' | 'ws-department'
  | 'gratitude-help' | 'gratitude-quality' | 'gratitude-mentoring'

const IMAGE_FOLDER = 'achievements/v3'

export function achievementImageUrl(name: AchievementImageName): string {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, '')
  return base
    ? `${base}/storage/v1/object/public/product-images/${IMAGE_FOLDER}/${name}.webp`
    : `/${IMAGE_FOLDER}/${name}.webp`
}

export function rankingImageName(area: 'revit' | 'ws', entityType: AchievementEntityType): AchievementImageName {
  return `${area}-${entityType}`
}

export function gratitudeImageName(category: string): AchievementImageName {
  if (category === 'quality') return 'gratitude-quality'
  if (category === 'mentoring') return 'gratitude-mentoring'
  return 'gratitude-help'
}

export function awardImageName(area: string, entityType: AchievementEntityType): AchievementImageName {
  if (area === 'revit' || area === 'ws') return rankingImageName(area, entityType)
  return gratitudeImageName(area.replace(/^gratitude_/, ''))
}
