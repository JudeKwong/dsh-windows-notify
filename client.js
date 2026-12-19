/**
 * Client half of the Windows notification bundle.
 *
 * The toast's activation runs a protocol handler outside the app, so the click
 * reaches this page through the Host: the handler records the session, and this
 * poller turns that record into one navigation. Polling is deliberate — the
 * click can arrive while the window is in the background, and a page-side
 * subscription would need a Host-to-Client event channel that does not exist.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-windows-notify',
  factory() {
    const ENDPOINT = '/dsh-notify/pending'
    const POLL_MS = 1500
    const REQUEST_TIMEOUT_MS = 4000

    return {
      apply(ctx) {
        let stopped = false
        let timer

        /** Select the session the user just clicked, when the UI can. */
        const open = (sessionId) => {
          const workspace = typeof ctx.get === 'function' ? (ctx.get('uiWorkspace') ?? ctx.uiWorkspace) : ctx.uiWorkspace
          if (workspace === undefined || typeof workspace.openSession !== 'function') return false
          try {
            workspace.openSession(sessionId)
            return true
          } catch {
            return false
          }
        }

        const tick = async () => {
          if (stopped) return
          try {
            const controller = new AbortController()
            const abort = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
            try {
              const response = await fetch(ENDPOINT, {
                credentials: 'same-origin',
                cache: 'no-store',
                signal: controller.signal,
              })
              if (response.ok) {
                const data = await response.json()
                if (typeof data?.session === 'string' && data.session.length > 0) open(data.session)
              }
            } finally {
              clearTimeout(abort)
            }
          } catch {
            // A restarting Host fails the request; the next tick retries.
          }
          if (!stopped) timer = setTimeout(() => { void tick() }, POLL_MS)
        }

        ctx.effect(() => {
          void tick()
          return () => {
            stopped = true
            clearTimeout(timer)
          }
        }, 'dsh-windows-notify: click poller')
      },
    }
  },
})
