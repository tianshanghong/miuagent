/**
 * Zero-dependency runtime compatibility polyfills for older WebKit/Chromium
 * WebViews. Every feature is installed only when absent; native APIs are left
 * untouched, and installing more than once is idempotent.
 */

export interface RuntimePolyfillEnv {
  readonly Symbol?: SymbolConstructor
  readonly ReadableStream?: typeof ReadableStream
  readonly Promise?: PromiseConstructor
  readonly AbortSignal?: typeof AbortSignal
  readonly AbortController?: typeof AbortController
  readonly Function?: FunctionConstructor
  readonly Object?: ObjectConstructor
  readonly Array?: ArrayConstructor
  readonly URL?: typeof URL
}

const NATIVE_INTRINSIC_RE = /^function\s+(Object|Array)\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/u

/** Install only the missing runtime APIs on the given environment (default globalThis). */
export function installRuntimePolyfills(env?: RuntimePolyfillEnv): void {
  const root = env ?? (globalThis as unknown as RuntimePolyfillEnv)
  const SymbolObj = root.Symbol ?? (env === undefined && typeof Symbol !== 'undefined' ? Symbol : undefined)
  if (SymbolObj !== undefined) {
    const symbolRecord = SymbolObj as unknown as Record<string, unknown> & {
      for(key: string): symbol
    }
    for (const name of ['dispose', 'asyncDispose'] as const) {
      if (symbolRecord[name] !== undefined) continue
      const value = typeof symbolRecord.for === 'function'
        ? symbolRecord.for(`Symbol.${name}`)
        : Symbol(name)
      Object.defineProperty(SymbolObj, name, {
        value,
        writable: false,
        enumerable: false,
        configurable: false,
      })
    }
  }

  const PromiseCtor = root.Promise
  if (PromiseCtor !== undefined && typeof (PromiseCtor as unknown as { withResolvers?: unknown }).withResolvers !== 'function') {
    Object.defineProperty(PromiseCtor, 'withResolvers', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function withResolvers<T>(this: PromiseConstructor): {
        promise: Promise<T>
        resolve(value: T | PromiseLike<T>): void
        reject(reason?: unknown): void
      } {
        const Ctor = typeof this === 'function' ? this : PromiseCtor
        let resolve!: (value: T | PromiseLike<T>) => void
        let reject!: (reason?: unknown) => void
        const promise = new Ctor<T>((res, rej) => {
          resolve = res
          reject = rej
        })
        return { promise, resolve, reject }
      },
    })
  }

  const expectedAsyncIterator = (root.Symbol as unknown as { asyncIterator?: symbol } | undefined)?.asyncIterator
    ?? (typeof Symbol !== 'undefined' ? Symbol.asyncIterator : undefined)
  const StreamCtor = root.ReadableStream
  if (StreamCtor !== undefined && expectedAsyncIterator !== undefined) {
    const proto = StreamCtor.prototype as unknown as Record<symbol, unknown>
    if (typeof proto[expectedAsyncIterator] !== 'function') {
      Object.defineProperty(proto, expectedAsyncIterator, {
        configurable: true,
        writable: true,
        enumerable: false,
        value: async function* iterateReadableStream<T>(this: ReadableStream<T>): AsyncGenerator<T, void, undefined> {
          const reader = this.getReader()
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) return
              yield value
            }
          } finally {
            try { await reader.cancel() } catch { /* already closed or errored */ }
            try { reader.releaseLock() } catch { /* pending read already failed */ }
          }
        },
      })
    }
  }

  const SignalCtor = root.AbortSignal
  if (SignalCtor !== undefined && typeof (SignalCtor as unknown as { any?: unknown }).any !== 'function') {
    Object.defineProperty(SignalCtor, 'any', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function any(signals: Iterable<AbortSignal>): AbortSignal {
        const unique: AbortSignal[] = []
        const seen = new Set<AbortSignal>()
        for (const signal of signals) {
          if (seen.has(signal)) continue
          seen.add(signal)
          unique.push(signal)
        }
        const ControllerCtor = root.AbortController
          ?? (typeof AbortController !== 'undefined' ? AbortController : undefined)
        if (ControllerCtor === undefined) throw new Error('AbortController is not available')
        const createController = (): AbortController => new ControllerCtor()
        for (const signal of unique) {
          if (!signal.aborted) continue
          const controller = createController()
          controller.abort(signal.reason)
          return controller.signal
        }
        const controller = createController()
        if (unique.length === 0) return controller.signal
        const listeners = new Map<AbortSignal, () => void>()
        const cleanup = (): void => {
          for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener)
          listeners.clear()
        }
        for (const signal of unique) {
          const listener = (): void => {
            cleanup()
            controller.abort(signal.reason)
          }
          listeners.set(signal, listener)
          signal.addEventListener('abort', listener, { once: true })
        }
        return controller.signal
      },
    })
  }

  if (SignalCtor !== undefined && typeof (SignalCtor as unknown as { timeout?: unknown }).timeout !== 'function') {
    Object.defineProperty(SignalCtor, 'timeout', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function timeout(ms: number): AbortSignal {
        const numeric = Number(ms)
        if (!Number.isFinite(numeric) || numeric < 0) {
          throw new TypeError('AbortSignal.timeout requires a finite non-negative number')
        }
        const ControllerCtor = root.AbortController
          ?? (typeof AbortController !== 'undefined' ? AbortController : undefined)
        if (ControllerCtor === undefined) throw new Error('AbortController is not available')
        const controller = new ControllerCtor()
        const timer = setTimeout(() => {
          const reason = typeof DOMException !== 'undefined'
            ? new DOMException('signal timed out', 'TimeoutError')
            : Object.assign(new Error('signal timed out'), { name: 'TimeoutError' })
          controller.abort(reason)
        }, numeric)
        if (typeof timer === 'object' && timer !== null && typeof (timer as { unref?: unknown }).unref === 'function') {
          (timer as { unref: () => void }).unref()
        }
        return controller.signal
      },
    })
  }

  const UrlCtor = root.URL ?? (env === undefined && typeof URL !== 'undefined' ? URL : undefined)
  if (UrlCtor !== undefined && typeof (UrlCtor as unknown as { canParse?: unknown }).canParse !== 'function') {
    Object.defineProperty(UrlCtor, 'canParse', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function canParse(url: string | URL, base?: string | URL): boolean {
        try {
          if (base === undefined) new UrlCtor(url)
          else new UrlCtor(url, base)
          return true
        } catch {
          return false
        }
      },
    })
  }

  // JavaScriptCore (Safari / all iOS & iPadOS browsers) and SpiderMonkey (Firefox)
  // format native constructors across multiple lines, while upstream dsh-tools and
  // dsh-cordis-host-runner compare against V8's single-line string verbatim.
  const FunctionCtor = root.Function ?? (env === undefined && typeof Function !== 'undefined' ? Function : undefined)
  const ObjectCtor = root.Object ?? (env === undefined && typeof Object !== 'undefined' ? Object : undefined)
  const ArrayCtor = root.Array ?? (env === undefined && typeof Array !== 'undefined' ? Array : undefined)
  if (FunctionCtor !== undefined && ObjectCtor !== undefined && ArrayCtor !== undefined) {
    const fnProto = FunctionCtor.prototype as unknown as { toString?: unknown }
    const originalToString = fnProto.toString
    if (typeof originalToString === 'function') {
      const needsNormalization = ([
        ['Object', ObjectCtor],
        ['Array', ArrayCtor],
      ] as const).some(([name, ctor]) => {
        try {
          const text = originalToString.call(ctor) as string
          return text !== `function ${name}() { [native code] }` && NATIVE_INTRINSIC_RE.test(text)
        } catch {
          return false
        }
      })
      if (needsNormalization) {
        const normalizedToString = function toString(this: unknown): string {
          const target = this === normalizedToString ? originalToString : this
          const text = originalToString.call(target) as string
          const match = NATIVE_INTRINSIC_RE.exec(text)
          return match !== null ? `function ${match[1]}() { [native code] }` : text
        }
        Object.defineProperty(FunctionCtor.prototype, 'toString', {
          configurable: true,
          writable: true,
          enumerable: false,
          value: normalizedToString,
        })
      }
    }
  }
}

installRuntimePolyfills()
