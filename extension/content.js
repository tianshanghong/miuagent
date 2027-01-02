/* Content script: relays page window messages to the extension background port. */
(function initDshMcpContentBridge() {
  'use strict'

  if (window.__DSH_MCP_BRIDGE_CONTENT__ === true) return
  window.__DSH_MCP_BRIDGE_CONTENT__ = true

  const core = globalThis.DshMcpBridgeCore
  const active = new Map()
  const KEEPALIVE_INTERVAL_MS = 20_000
  const extensionVersion = (() => {
    try { return chrome.runtime.getManifest?.().version } catch { return undefined }
  })()

  function postToPage(message) {
    window.postMessage(Object.assign({
      channel: core.CHANNEL,
      source: core.EXTENSION_SOURCE,
    }, message), window.location.origin)
  }

  function clearKeepalive(entry) {
    if (entry.keepaliveTimer !== null && entry.keepaliveTimer !== undefined) {
      clearInterval(entry.keepaliveTimer)
      entry.keepaliveTimer = null
    }
  }

  function release(id) {
    const entry = active.get(id)
    if (entry === undefined) return
    clearKeepalive(entry)
    active.delete(id)
    try { entry.removed = true; entry.port.disconnect() } catch { /* port already closed */ }
  }

  function startFetch(data) {
    const validated = core.validateRequest({
      url: data.url,
      method: data.method,
      headers: data.headers,
      bodyBase64: data.body,
    })
    if (!validated.ok) {
      postToPage({ type: 'error', id: data.id, message: validated.error })
      return
    }
    let port
    try {
      port = chrome.runtime.connect({ name: 'dsh-mcp-bridge' })
    } catch (error) {
      postToPage({ type: 'error', id: data.id, message: error instanceof Error ? error.message : String(error) })
      return
    }
    const entry = { port, id: data.id, keepaliveTimer: null }
    active.set(data.id, entry)
    entry.keepaliveTimer = setInterval(() => {
      if (entry.removed) return
      try {
        entry.port.postMessage({ type: 'keepalive', id: data.id })
      } catch {
        const wasActive = active.get(data.id) === entry
        clearKeepalive(entry)
        if (wasActive) active.delete(data.id)
        entry.removed = true
        try { entry.port.disconnect() } catch { /* port already closed */ }
        if (wasActive) postToPage({ type: 'error', id: data.id, message: 'MCP bridge port disconnected' })
      }
    }, KEEPALIVE_INTERVAL_MS)
    port.onMessage.addListener((message) => {
      if (entry.removed) return
      if (message === null || typeof message !== 'object') return
      if (message.type === 'keepalive') return
      if (message.type === 'head') {
        postToPage({ type: 'head', id: data.id, status: message.status, statusText: message.statusText, headers: message.headers })
      } else if (message.type === 'chunk') {
        postToPage({ type: 'chunk', id: data.id, data: message.data })
      } else if (message.type === 'end') {
        postToPage({ type: 'end', id: data.id })
        release(data.id)
      } else if (message.type === 'error') {
        postToPage({ type: 'error', id: data.id, message: typeof message.message === 'string' ? message.message : 'MCP bridge request failed' })
        release(data.id)
      }
    })
    port.onDisconnect.addListener(() => {
      clearKeepalive(entry)
      if (entry.removed) return
      const wasActive = active.get(data.id) === entry
      active.delete(data.id)
      if (wasActive) postToPage({ type: 'error', id: data.id, message: 'MCP bridge port disconnected' })
    })
    port.postMessage({
      type: 'start',
      id: data.id,
      url: validated.url,
      method: validated.method,
      headers: validated.headers,
      bodyBase64: validated.bodyBase64,
    })
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return
    const data = event.data
    if (data === null || typeof data !== 'object') return
    if (data.channel !== core.CHANNEL || data.source !== core.PAGE_SOURCE) return
    if (data.type === 'ping') {
      postToPage({ type: 'pong', id: data.id, ...(typeof extensionVersion === 'string' ? { version: extensionVersion } : {}) })
      return
    }
    if (data.type === 'fetch') {
      startFetch(data)
      return
    }
    if (data.type === 'abort') {
      const entry = active.get(data.id)
      if (entry === undefined) return
      entry.removed = true
      clearKeepalive(entry)
      active.delete(data.id)
      try { entry.port.postMessage({ type: 'abort', id: data.id }) } catch { /* port closed */ }
      try { entry.port.disconnect() } catch { /* port closed */ }
    }
  })
})()
