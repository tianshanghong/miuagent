/* MV3 service worker: performs extension-host fetches without browser CORS restrictions. */
/* global importScripts, chrome */
importScripts('bridge-core.js')

const core = self.DshMcpBridgeCore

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
      const headers = new Headers()
      for (const [name, value] of validated.headers) headers.append(name, value)
      const init = {
        method: validated.method,
        headers,
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      }
      if (validated.bodyBase64 !== null && validated.bodyBase64 !== undefined) {
        init.body = core.base64ToBytes(validated.bodyBase64)
      }
      const response = await fetch(validated.url, init)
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
