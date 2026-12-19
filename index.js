/**
 * Windows toast notifications for DeepSeek Harness.
 *
 * The plugin is a passive observer: it listens to the session event feed for a
 * finished turn and to the user-question waterfall for a pending prompt, then
 * hands one prebuilt toast to `powershell.exe`, which owns the Windows Runtime
 * call that shows it. Nothing here may delay or veto agent work, so every
 * handler is synchronous, never awaits, and contains its own failure.
 *
 * Toasts are posted under the Application User Model ID of the installed
 * desktop app (`com.deepseek.dsh`, the id on its Start Menu shortcut), so the
 * window and the Action Center show "DeepSeek Harness" rather than PowerShell.
 *
 * Clicking a toast opens its conversation. Windows cannot hand a click back to
 * this process (the toast belongs to the app's identity, not ours), so the
 * toast activates the `dsh-notify:` protocol instead: `click.vbs` records the
 * session in `pending.txt` and brings the app forward, the client half polls
 * `/dsh-notify/pending`, and it calls `uiWorkspace.openSession()`.
 */

import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Defaults, identical to the shipped `cordis.patch.yml` row. */
const DEFAULTS = {
  enabled: true,
  language: 'auto',
  sound: true,
  includeExcerpt: true,
  onTurnComplete: true,
  onQuestion: true,
  onApproval: true,
  onError: true,
  onBlocked: true,
  ignoreSubagents: true,
  minTurnMs: 5000,
  maxChars: 180,
  appId: 'com.deepseek.dsh',
  clickToOpen: true,
  selfTest: false,
}

/** Notification copy, keyed by language. */
const COPY = {
  zh: {
    done: '任务完成',
    doneTruncated: '任务完成（达到长度上限）',
    question: 'AI 需要你回答',
    approval: 'AI 需要你确认',
    error: 'AI 出错了',
    blocked: '任务被中断',
    noDetail: '打开 DeepSeek Harness 查看详情。',
    open: '打开对话',
  },
  en: {
    done: 'Task complete',
    doneTruncated: 'Task complete (length limit)',
    question: 'The agent has a question',
    approval: 'The agent needs your confirmation',
    error: 'The agent stopped with an error',
    blocked: 'The turn was blocked',
    noDetail: 'Open DeepSeek Harness for details.',
    open: 'Open conversation',
  },
}

/** Upper bound on simultaneously running toast processes. */
const MAX_TOASTS = 4

/** Ignore a repeat of the same toast inside this window. */
const DUPLICATE_WINDOW_MS = 1500

/** Keep the plugin inert instead of logging on every event of a foreign platform. */
const SUPPORTED = process.platform === 'win32'

/** Protocol registered per user so a click can reach this Host. */
const PROTOCOL = 'dsh-notify'

/** Marker file the protocol handler writes and the Host consumes. */
const HANDLER_SCRIPT = 'click.vbs'

/** A click older than this is stale: the user is no longer asking to navigate. */
const PENDING_TTL_MS = 120_000

/** Session ids are opaque ASCII tokens; anything else never reaches a URL. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,80}$/

/** Resolve the Windows PowerShell host that carries the Windows Runtime call. */
const powershellPath = () => {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Read the row config defensively; it arrives unvalidated from the patch. */
const readConfig = (raw) => {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = source[key]
    if (typeof value === typeof DEFAULTS[key]) config[key] = value
  }
  config.minTurnMs = Math.max(0, Math.floor(config.minTurnMs))
  config.maxChars = Math.min(400, Math.max(40, Math.floor(config.maxChars)))
  if (!/^[A-Za-z0-9._\\{}-]+$/.test(config.appId)) config.appId = DEFAULTS.appId
  if (config.language !== 'zh' && config.language !== 'en') config.language = 'auto'
  return config
}

/** Resolve the copy language once, from the locale the Host process reports. */
const resolveLanguage = (config) => {
  if (config.language !== 'auto') return config.language
  let locale = ''
  try {
    locale = new Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    locale = process.env.LANG ?? ''
  }
  return /^zh/i.test(locale) ? 'zh' : 'en'
}

/** Escape text for XML content, dropping control characters a toast cannot carry. */
const escapeXml = (text) => text
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;')

/** Collapse whitespace and cut to one line that fits the toast. */
const shorten = (text, maxChars) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  const characters = [...flat]
  return characters.length <= maxChars ? flat : `${characters.slice(0, maxChars).join('').trimEnd()}…`
}

/** Join the text blocks of one message, ignoring reasoning and tool content. */
const textOfContent = (content) => {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
  }
  return parts.join('\n')
}

/** The last paragraph of a reply says more about the outcome than its opening. */
const excerptOf = (text, maxChars) => {
  const paragraphs = String(text ?? '').split(/\n\s*\n/).map((part) => part.trim()).filter((part) => part.length > 0)
  const last = paragraphs.length > 0 ? paragraphs[paragraphs.length - 1] : ''
  return shorten(last, maxChars)
}

/**
 * Build the ToastGeneric document; the first text line is the heading.
 * A `launch` URI turns both the body click and the action button into
 * protocol activation, which is the only path back to a running Host.
 */
const toastXml = ({ title, lines, sound, long, launch, openLabel }) => {
  const texts = [title, ...lines].filter((line) => typeof line === 'string' && line.trim().length > 0).slice(0, 3)
  const body = texts.map((line) => `      <text>${escapeXml(line)}</text>`).join('\n')
  const audio = sound
    ? '  <audio src="ms-winsoundevent:Notification.Default" />'
    : '  <audio silent="true" />'
  const attributes = [`duration="${long ? 'long' : 'short'}"`]
  const actions = []
  if (launch !== undefined) {
    attributes.push('activationType="protocol"', `launch="${escapeXml(launch)}"`)
    actions.push(
      '  <actions>',
      `    <action content="${escapeXml(openLabel)}" activationType="protocol" arguments="${escapeXml(launch)}" />`,
      '  </actions>',
    )
  }
  return [
    `<toast ${attributes.join(' ')}>`,
    '  <visual>',
    '    <binding template="ToastGeneric">',
    body,
    '    </binding>',
    '  </visual>',
    ...actions,
    audio,
    '</toast>',
  ].join('\n')
}

/** The Windows Runtime call, written as a PowerShell script for -EncodedCommand. */
const powershellScript = (appId, xmlBase64) => [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null',
  `$xmlText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${xmlBase64}'))`,
  '$document = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$document.LoadXml($xmlText)',
  '$toast = New-Object Windows.UI.Notifications.ToastNotification $document',
  `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${appId}').Show($toast)`,
].join('\n')

/**
 * Mount the notification bundle.
 * @param ctx - Host plugin context.
 * @param config - the row's config, unvalidated because the bundle ships no Config schema.
 */
export function apply(ctx, config) {
  const options = readConfig(config)
  const copy = COPY[resolveLanguage(options)]
  const log = (level, message) => ctx.logger?.[level]?.(`dsh-windows-notify: ${message}`)

  /** Running toast processes, so a burst of events cannot flood the desktop. */
  const running = new Set()
  /** Last time each toast signature was posted, to swallow duplicates. */
  const recent = new Map()

  /**
   * The protocol URI Windows opens when the toast is clicked. Nothing is
   * attached when the feature is off or the id would not survive a URL.
   */
  const launchOf = (sessionId) => {
    if (!options.clickToOpen) return undefined
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return undefined
    return `${PROTOCOL}://open?session=${encodeURIComponent(sessionId)}`
  }

  const showToast = (signature, toast) => {
    if (!SUPPORTED) return
    const now = Date.now()
    const previous = recent.get(signature)
    if (previous !== undefined && now - previous < DUPLICATE_WINDOW_MS) return
    recent.set(signature, now)
    if (recent.size > 32) {
      for (const [key, time] of recent) if (now - time > 60_000) recent.delete(key)
    }
    if (running.size >= MAX_TOASTS) {
      log('warn', 'skipped a notification because too many toasts are still starting')
      return
    }

    const xml = toastXml({ ...toast, launch: launchOf(toast.sessionId), openLabel: copy.open })
    const script = powershellScript(options.appId, Buffer.from(xml, 'utf8').toString('base64'))
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    let child
    try {
      child = spawn(powershellPath(), [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        encoded,
      ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      log('warn', `could not start PowerShell: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    running.add(child)
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += String(chunk)
    })
    child.on('error', (error) => {
      running.delete(child)
      log('warn', `PowerShell failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    child.on('close', (code) => {
      running.delete(child)
      if (code !== 0) {
        const detail = stderr.replace(/\s+/g, ' ').trim().slice(0, 300)
        log('warn', `toast exited with code ${code}${detail.length > 0 ? `: ${detail}` : ''}`)
      }
    })
  }

  /** The session title, or the workspace folder name when no title is logged. */
  const sessionLabelOf = (session) => {
    try {
      const snapshot = ctx.get('sessionTitle')?.get?.(session)
      if (typeof snapshot?.title === 'string' && snapshot.title.trim().length > 0) return shorten(snapshot.title, 80)
    } catch {
      // A missing title service only costs the nicer heading.
    }
    const cwd = session?.header?.cwd
    if (typeof cwd === 'string' && cwd.length > 0) {
      const folder = cwd.split(/[\\/]/).filter((part) => part.length > 0).pop()
      if (folder !== undefined) return shorten(folder, 80)
    }
    return ''
  }

  const sessionOf = (agentId) => {
    if (agentId === undefined) return undefined
    try {
      return ctx.get('sessions')?.get?.(agentId)
    } catch {
      return undefined
    }
  }

  /** Sessions the user created themselves, rather than internal child runs. */
  const isUserFacing = (session) => {
    if (!options.ignoreSubagents) return true
    if (session === undefined) return true
    return session.header?.origin === undefined && session.header?.parentSession === undefined
  }

  /** Per-session turn start time and last reply text, both dropped at turn end. */
  const turnStartedAt = new Map()
  const lastReply = new Map()

  const notifyQuestion = (request) => {
    const question = Array.isArray(request?.questions) ? request.questions[0] : undefined
    if (question === undefined) return
    const intent = question.intent
    const approval = intent?.kind === 'approval'
    let body = typeof question.question === 'string' ? question.question : ''
    if (approval) {
      const display = intent.display?.question
      const localized = copy === COPY.zh ? display?.zh : display?.en
      body = localized ?? display?.en ?? body
    }
    const label = sessionLabelOf(sessionOf(request?.agent?.id))
    showToast(`question:${body}`, {
      sessionId: request?.agent?.id,
      title: approval ? copy.approval : copy.question,
      lines: [shorten(body, options.maxChars) || copy.noDetail, label],
      sound: options.sound,
      long: true,
    })
  }

  const notifyApproval = (request) => {
    const display = request?.displayReason
    const localized = copy === COPY.zh ? display?.zh : display?.en
    const reason = localized ?? display?.en ?? (typeof request?.reason === 'string' ? request.reason : '')
    const tool = typeof request?.toolName === 'string' ? request.toolName : ''
    const body = reason.length > 0 ? shorten(reason, options.maxChars) : tool
    if (body.length === 0) return
    showToast(`approval:${tool}:${body}`, {
      sessionId: request?.agent?.id,
      title: copy.approval,
      lines: [body, sessionLabelOf(sessionOf(request?.agent?.id))],
      sound: options.sound,
      long: true,
    })
  }

  const notifyTurnEnd = (session, event) => {
    const startedAt = turnStartedAt.get(session.id)
    turnStartedAt.delete(session.id)
    const reply = lastReply.get(session.id)
    lastReply.delete(session.id)
    if (!isUserFacing(session)) return

    const reason = event.data?.reason ?? { kind: 'completed' }
    const kind = typeof reason.kind === 'string' ? reason.kind : 'completed'
    // A turn the user cancelled, an app shutdown, or a fork owes no alert.
    if (kind === 'aborted' || kind === 'interrupted' || kind === 'forked') return
    if (options.minTurnMs > 0 && startedAt !== undefined && event.time - startedAt < options.minTurnMs) return

    const label = sessionLabelOf(session)
    if (kind === 'error') {
      if (!options.onError) return
      const failure = typeof reason.error?.message === 'string' ? reason.error.message : ''
      showToast(`error:${session.id}`, {
        sessionId: session.id,
        title: copy.error,
        lines: [label, shorten(failure, options.maxChars)],
        sound: options.sound,
        long: true,
      })
      return
    }
    if (kind === 'blocked') {
      if (!options.onBlocked) return
      showToast(`blocked:${label}`, {
        sessionId: session.id,
        title: copy.blocked,
        lines: [label],
        sound: options.sound,
        long: true,
      })
      return
    }
    if (!options.onTurnComplete) return
    const truncated = kind === 'max-tokens'
    const excerpt = options.includeExcerpt && reply !== undefined ? excerptOf(reply, options.maxChars) : ''
    showToast(`done:${label}:${excerpt}`, {
      sessionId: session.id,
      title: truncated ? copy.doneTruncated : copy.done,
      lines: [label, excerpt],
      sound: options.sound,
      long: false,
    })
  }

  if (!SUPPORTED) {
    log('info', 'Windows toasts are unavailable on this platform; the plugin stays idle')
    return
  }

  // ------------------------------------------------- click-to-open channel

  const dataDir = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), 'dsh-windows-notify')
  const pendingFile = path.join(dataDir, 'pending.txt')

  /** Consume the marker the protocol handler wrote, once it is fresh enough. */
  const takePending = () => {
    try {
      const stat = fs.statSync(pendingFile)
      const text = fs.readFileSync(pendingFile, 'utf8').trim()
      fs.rmSync(pendingFile, { force: true })
      if (Date.now() - stat.mtimeMs > PENDING_TTL_MS) return undefined
      return SESSION_ID.test(text) ? text : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Publish the protocol handler for this user and point `dsh-notify:` at it.
   * The registration is deliberately not removed on unload: a toast already in
   * the Action Center keeps working after the plugin is disabled or reloaded.
   */
  const installClickHandler = async () => {
    fs.mkdirSync(dataDir, { recursive: true })
    const installed = path.join(dataDir, HANDLER_SCRIPT)
    fs.copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), HANDLER_SCRIPT), installed)
    const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    const wscript = path.join(systemRoot, 'System32', 'wscript.exe')
    const command = `"${wscript}" //B //Nologo "${installed}" "%1"`
    const key = `HKCU\\Software\\Classes\\${PROTOCOL}`
    await run('reg.exe', ['add', key, '/ve', '/d', `URL:${PROTOCOL}`, '/f'], { windowsHide: true })
    await run('reg.exe', ['add', key, '/v', 'URL Protocol', '/d', '', '/f'], { windowsHide: true })
    await run('reg.exe', ['add', `${key}\\shell\\open\\command`, '/ve', '/d', command, '/f'], { windowsHide: true })
  }

  if (options.clickToOpen) {
    installClickHandler().then(
      () => log('info', 'clicking a toast opens its conversation'),
      (error) => log('warn', `could not register the ${PROTOCOL} protocol: ${error instanceof Error ? error.message : String(error)}`),
    )
  }

  // The client half polls this; `required` is enough because only the page reads it.
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/dsh-notify',
      auth: 'required',
      handler: async (incoming, outgoing) => {
        const url = new URL(incoming.url ?? '/', 'http://127.0.0.1')
        const pathname = url.pathname.slice('/dsh-notify'.length) || '/'
        const method = (incoming.method ?? 'GET').toUpperCase()
        if (pathname === '/pending' && (method === 'GET' || method === 'HEAD')) {
          const session = takePending()
          outgoing.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          outgoing.end(method === 'HEAD' ? undefined : JSON.stringify(session === undefined ? {} : { session }))
          return
        }
        outgoing.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
        outgoing.end('{}')
      },
    }), 'dsh-windows-notify: click route')
  }

  ctx.on('session/event', (session, event) => {
    if (!options.enabled) return
    try {
      switch (event.type) {
        case 'turn/start':
          turnStartedAt.set(session.id, event.time)
          break
        case 'assistant/message': {
          const text = textOfContent(event.data?.message?.content)
          if (text.length > 0) lastReply.set(session.id, text)
          break
        }
        case 'turn/end':
          notifyTurnEnd(session, event)
          break
        default:
          break
      }
    } catch (error) {
      log('warn', `session observer failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  ctx.on('session/disposed', (session) => {
    turnStartedAt.delete(session.id)
    lastReply.delete(session.id)
  })

  // Observe the prompt and let the real answerer claim it: never consume it.
  ctx.on('user-questions/request', (request, next) => {
    if (options.enabled && options.onQuestion) {
      try {
        notifyQuestion(request)
      } catch (error) {
        log('warn', `question observer failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return next()
    // The web client's answerer claims this waterfall and never calls `next`,
    // so an observer registered after it would never run.
  }, { prepend: true })

  ctx.on('approval/request', (request, next) => {
    if (options.enabled && options.onApproval) {
      try {
        notifyApproval(request)
      } catch (error) {
        log('warn', `approval observer failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return next()
  }, { prepend: true })

  // Agent failures outside a durable turn position get their own alert.
  ctx.on('api-session/error', (sessionId, message) => {
    if (!options.enabled || !options.onError) return
    try {
      const session = sessionOf(sessionId)
      if (!isUserFacing(session)) return
      const label = session === undefined ? '' : sessionLabelOf(session)
      // Same signature as a turn that ends with an error, so one failure
      // reported through both paths still rings once.
      showToast(`error:${sessionId}`, {
        sessionId,
        title: copy.error,
        lines: [label, shorten(message, options.maxChars)],
        sound: options.sound,
        long: true,
      })
    } catch (error) {
      log('warn', `failure observer failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // `selfTest` posts one sample of each kind so the toast channel can be checked
  // without waiting for a real turn to finish; leave it off in normal use.
  if (options.selfTest) {
    ctx.effect(() => {
      const sample = (title, lines, long) => showToast(`selftest:${title}`, {
        title,
        lines,
        sound: options.sound,
        long,
      })
      sample(copy.done, ['dsh-windows-notify', 'selfTest'], false)
      const second = setTimeout(() => sample(copy.question, ['selfTest'], true), 700)
      const third = setTimeout(() => sample(copy.error, ['dsh-windows-notify', 'selfTest'], true), 1400)
      return () => {
        clearTimeout(second)
        clearTimeout(third)
      }
    }, 'dsh-windows-notify: self test')
  }
}
