import type { CaptureResult, PostHogConfig } from 'posthog-js'

export const GRATITUDE_DIALOG_EVENT = 'gratitude_dialog_interaction'

const PRODUCTION_ORIGIN = 'https://gamification.eneca.by'
const HEATMAP_EVENT = '$$heatmap'

interface HeatmapClick {
  type: 'click'
  x: number
  y: number
  target_fixed: boolean
}

function isHeatmapClick(value: unknown): value is HeatmapClick {
  return typeof value === 'object' && value !== null
    && 'type' in value && value.type === 'click'
    && 'x' in value && typeof value.x === 'number'
    && 'y' in value && typeof value.y === 'number'
    && 'target_fixed' in value && typeof value.target_fixed === 'boolean'
}

function homeClicks(data: unknown, homeUrl: string): HeatmapClick[] {
  if (typeof data !== 'object' || data === null) return []

  // A single SDK batch can contain clicks from multiple routes in the app.
  return Object.entries(data).flatMap(([url, points]) => {
    if (url.split(/[?#]/, 1)[0] !== homeUrl || !Array.isArray(points)) return []
    return points.filter(isHeatmapClick).map(({ type, x, y, target_fixed }) => ({ type, x, y, target_fixed }))
  })
}

function filterEvent(event: CaptureResult, origin: string): CaptureResult | null {
  const { event: name, properties, uuid, timestamp } = event
  const common = {
    token: properties.token,
    distinct_id: properties.distinct_id,
    $process_person_profile: false,
    $geoip_disable: true,
    environment: origin === PRODUCTION_ORIGIN ? 'production' : 'test',
  }

  if (name === GRATITUDE_DIALOG_EVENT) {
    const { screen, control, result, click_count, duration_ms } = properties
    return { event: name, uuid, timestamp, properties: { ...common, screen, control, result, click_count, duration_ms } }
  }

  if (name === HEATMAP_EVENT) {
    const homeUrl = `${origin}/`
    const clicks = homeClicks(properties.$heatmap_data, homeUrl)
    if (clicks.length === 0) return null

    const { $device_type, $viewport_height, $viewport_width } = properties
    return {
      event: name,
      uuid,
      timestamp,
      properties: {
        ...common,
        $current_url: homeUrl,
        $device_type,
        $viewport_height,
        $viewport_width,
        $heatmap_data: { [homeUrl]: clicks },
      },
    }
  }

  return null
}

export function getPostHogSetup(origin: string): { token: string; options: Partial<PostHogConfig> } | null {
  const localOrigin = process.env.NODE_ENV === 'development' ? process.env.NEXT_PUBLIC_POSTHOG_LOCAL_ORIGIN : undefined
  if (origin !== PRODUCTION_ORIGIN && origin !== localOrigin) return null

  const token = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST
  if (!token || !host) {
    if (process.env.NODE_ENV === 'development') {
      console.warn('PostHog requires NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN and NEXT_PUBLIC_POSTHOG_HOST to send events.')
    }
    return null
  }

  return {
    token,
    options: {
      api_host: host,
      defaults: '2026-08-30',
      persistence: 'memory',
      person_profiles: 'never',
      autocapture: false,
      capture_pageview: false,
      capture_pageleave: false,
      capture_dead_clicks: false,
      capture_exceptions: false,
      capture_performance: false,
      capture_heatmaps: true,
      rageclick: false,
      disable_session_recording: true,
      disable_surveys: true,
      disable_product_tours: true,
      disable_conversations: true,
      disable_web_experiments: true,
      disable_external_dependency_loading: true,
      advanced_disable_feature_flags: true,
      before_send: (event) => filterEvent(event, origin),
    },
  }
}
