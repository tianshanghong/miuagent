/* MV3 service worker: performs extension-host fetches without browser CORS restrictions. */
/* global importScripts, chrome */
importScripts('bridge-core.js')

const core = self.DshMcpBridgeCore

let originStripRulePromise

function ensureOriginStripRule() {
  const dnr = chrome.declarativeNetRequest
  if (dnr === undefined || dnr === null || typeof dnr.updateSessionRules !== 'function') {
    return Promise.resolve()
  }
  if (originStripRulePromise !== undefined) return originStripRulePromise
  originStripRulePromise = Promise.resolve()
    .then(() => dnr.updateSessionRules({
      removeRuleIds: [core.ORIGIN_STRIP_RULE_ID],
      addRules: [core.buildOriginStripRule(chrome.runtime.id)],
    }))
    .catch(() => {
      originStripRulePromise = undefined
    })
  return originStripRulePromise
}

void ensureOriginStripRule()
if (chrome.runtime.onInstalled?.addListener) {
  chrome.runtime.onInstalled.addListener(() => { void ensureOriginStripRule() })
}
if (chrome.runtime.onStartup?.addListener) {
  chrome.runtime.onStartup.addListener(() => { void ensureOriginStripRule() })
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dsh-mcp-bridge') return
  if (!core.isAllowedAppSender(port.sender, chrome.runtime.id, core.ALLOWED_APP_ORIGINS)) {
    port.disconnect()
    return
  }
  const active = new Map()

  function abortAll() {
    for (const entry of active.values()) {
      try { entry.controller.abort() } catch { /* already aborted */ }
    }
    active.clear()
  }

  port.onDisconnect.addListener(abortAll)

  port.onMessage.addListener((message) => {
    if (message === null || typeof message !== 'object') return
    if (message.type === 'keepalive') {
      if (active.has(message.id)) {
        try { port.postMessage({ type: 'keepalive', id: message.id }) } catch { /* closed */ }
      }
      return
    }
    if (message.type === 'abort') {
      const entry = active.get(message.id)
      if (entry !== undefined) {
        active.delete(message.id)
        try { entry.controller.abort() } catch { /* already aborted */ }
      }
      return
    }
    if (message.type !== 'start') return
    void handleStart(message)
  })

  async function handleStart(message) {
    const id = message.id
    const validated = core.validateRequest({
      url: message.url,
      method: message.method,
      headers: message.headers,
      bodyBase64: message.bodyBase64,
    })
    if (!validated.ok) {
      try { port.postMessage({ type: 'error', id, message: validated.error }) } catch { /* closed */ }
      return
    }
    const controller = new AbortController()
    active.set(id, { controller })
    try {
      await ensureOriginStripRule()
      if (active.get(id) === undefined) return
      const headers = new Headers()
      for (const [name, value] of validated.headers) headers.append(name, value)
      const bodyBytes = validated.bodyBase64 !== null && validated.bodyBase64 !== undefined
        ? core.base64ToBytes(validated.bodyBase64)
        : undefined
      let currentUrl = validated.url
      let redirects = 0
      let opaqueFallback = false
      let response
      for (;;) {
        if (active.get(id) === undefined) return
        const init = {
          method: validated.method,
          headers,
          credentials: 'omit',
          redirect: 'manual',
          signal: controller.signal,
        }
        if (bodyBytes !== undefined) init.body = bodyBytes
        response = await fetch(currentUrl, init)
        if (response.type === 'opaqueredirect') {
          // Chromium hides 3xx status/Location on manual redirects from extension workers.
          // Only a same-origin trailing-slash retry is safe to infer without following cross-origin.
          if (redirects >= core.MAX_SAME_ORIGIN_REDIRECTS) {
            throw new Error('Refusing more than ' + String(core.MAX_SAME_ORIGIN_REDIRECTS) + ' same-origin redirects')
          }
          let slashUrl
          try {
            const parsed = new URL(currentUrl)
            if (parsed.pathname.endsWith('/')) throw new Error('already trailing slash')
            parsed.pathname = parsed.pathname + '/'
            slashUrl = parsed.href
          } catch {
            throw new Error('Refusing cross-origin redirect or unsupported opaque redirect from ' + currentUrl)
          }
          opaqueFallback = true
          redirects += 1
          currentUrl = slashUrl
          continue
        }
        if (response.status >= 300 && response.status <= 399) {
          if (redirects >= core.MAX_SAME_ORIGIN_REDIRECTS) {
            try { await response.body?.cancel() } catch { /* already closed */ }
            throw new Error('Refusing more than ' + String(core.MAX_SAME_ORIGIN_REDIRECTS) + ' same-origin redirects')
          }
          const resolved = core.resolveSafeSameOriginRedirect(currentUrl, response.status, response.headers.get('location'))
          try { await response.body?.cancel() } catch { /* already closed */ }
          if (!resolved.ok) throw new Error(resolved.error)
          redirects += 1
          currentUrl = resolved.url
          continue
        }
        if (opaqueFallback && (response.status === 404 || response.status === 405)) {
          try { await response.body?.cancel() } catch { /* already closed */ }
          throw new Error('Refusing cross-origin redirect or unsupported opaque redirect from ' + validated.url)
        }
        break
      }
      if (active.get(id) !== undefined) {
        port.postMessage({
          type: 'head',
          id,
          status: response.status,
          statusText: response.statusText,
          headers: [...response.headers.entries()],
        })
      }
      const noBody = response.status === 204 || response.status === 205 || response.status === 304
        || validated.method === 'HEAD' || response.body === null
      if (noBody) {
        if (active.get(id) !== undefined) port.postMessage({ type: 'end', id })
        active.delete(id)
        return
      }
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (active.get(id) === undefined) {
            try { await reader.cancel() } catch { /* cancelled */ }
            return
          }
          if (value !== undefined && value.byteLength > 0) {
            port.postMessage({ type: 'chunk', id, data: core.bytesToBase64(value) })
          }
        }
      } finally {
        reader.releaseLock()
      }
      if (active.get(id) !== undefined) {
        port.postMessage({ type: 'end', id })
        active.delete(id)
      }
    } catch (error) {
      const entry = active.get(id)
      if (entry === undefined) return
      active.delete(id)
      if (controller.signal.aborted) return
      try {
        port.postMessage({ type: 'error', id, message: error instanceof Error ? error.message : String(error) })
      } catch { /* port closed */ }
    }
  }
})
