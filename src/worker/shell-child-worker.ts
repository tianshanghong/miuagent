import '../shared/runtime-polyfills.ts'
import { isDshWebShellStartFrame, runDshWebShellProcess } from './shell-child.ts'

const SHELL_CHILD_BOOTED = Symbol.for('dsh-web.shell-child-worker.booted')
const globalRecord = globalThis as Record<symbol, boolean | undefined>

if (!globalRecord[SHELL_CHILD_BOOTED]) {
  globalRecord[SHELL_CHILD_BOOTED] = true
  let started = false
  self.addEventListener('message', (event: MessageEvent) => {
    if (started || !isDshWebShellStartFrame(event.data)) return
    started = true
    runDshWebShellProcess(event.data, self)
  })
}
