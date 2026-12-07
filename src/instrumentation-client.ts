import { getPostHogSetup, GRATITUDE_DIALOG_EVENT } from '@/config/posthog'
import { observeGratitudeDialog } from '@/modules/gratitudes/dialog-analytics'

const setup = getPostHogSetup(window.location.origin)

if (setup) {
  void import('posthog-js').then(({ default: posthog }) => {
    posthog.init(setup.token, setup.options)
    observeGratitudeDialog((interaction) => posthog.capture(GRATITUDE_DIALOG_EVENT, { ...interaction }))
  }).catch(() => {})
}
