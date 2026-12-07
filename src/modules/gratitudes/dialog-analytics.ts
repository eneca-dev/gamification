const DIALOG_SELECTOR = '[role="dialog"][aria-labelledby="send-gratitude-title"]'
const CONTROL_SELECTOR = '[data-gratitude-dialog-control]'
const RESPONSE_LIMIT_MS = 2_000

type DialogControl = 'open' | 'close'
type DialogResult = 'responded' | 'no_response'
type DialogScreen = '/' | '/gratitudes'

export interface GratitudeDialogInteraction {
  screen: DialogScreen
  control: DialogControl
  result: DialogResult
  click_count: number
  duration_ms: number
}

interface PendingInteraction {
  screen: DialogScreen
  control: DialogControl
  clickCount: number
  dispose: () => void
}

export function observeGratitudeDialog(capture: (interaction: GratitudeDialogInteraction) => void): () => void {
  let pending: PendingInteraction | undefined

  function onClick(event: MouseEvent) {
    const target = event.target instanceof Element ? event.target.closest(CONTROL_SELECTOR) : null
    const control = target?.getAttribute('data-gratitude-dialog-control')
    if (control !== 'open' && control !== 'close') return

    const screen = window.location.pathname
    if (screen !== '/' && screen !== '/gratitudes') return

    if (pending?.screen === screen && pending.control === control) {
      pending.clickCount += 1
      return
    }
    pending?.dispose()

    const hasResponded = () => Boolean(document.querySelector(DIALOG_SELECTOR)) === (control === 'open')
    if (hasResponded()) return

    const start = performance.now()
    const observer = new MutationObserver(() => {
      if (window.location.pathname !== screen) {
        interaction.dispose()
      } else if (hasResponded()) {
        finish('responded')
      }
    })
    const timeout = window.setTimeout(() => finish('no_response'), RESPONSE_LIMIT_MS)
    const interaction: PendingInteraction = {
      screen,
      control,
      clickCount: 1,
      dispose() {
        observer.disconnect()
        window.clearTimeout(timeout)
        pending = undefined
      },
    }

    function finish(result: DialogResult) {
      interaction.dispose()
      if (window.location.pathname !== screen) return

      capture({
        screen: interaction.screen,
        control: interaction.control,
        result,
        click_count: interaction.clickCount,
        duration_ms: Math.round(performance.now() - start),
      })
    }

    pending = interaction
    observer.observe(document.body, { childList: true, subtree: true })
  }

  document.addEventListener('click', onClick, true)
  return () => {
    document.removeEventListener('click', onClick, true)
    pending?.dispose()
  }
}
