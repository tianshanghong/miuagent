import { defineTool, isJsonSchemaRecord, isPlainJsonArray } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import { installRuntimePolyfills } from '../src/shared/runtime-polyfills.ts'

function makeFakeStream(options: { chunks?: string[]; error?: Error } = {}) {
  const chunks = [...(options.chunks ?? [])]
  const reader = {
    read: vi.fn(async () => {
      if (options.error !== undefined) throw options.error
      if (chunks.length === 0) return { done: true, value: undefined }
      return { done: false, value: chunks.shift() }
    }),
    cancel: vi.fn(async () => {}),
    releaseLock: vi.fn(),
  }
  class FakeReadableStream {
    getReader() { return reader }
  }
  return { stream: new FakeReadableStream() as unknown as AsyncIterable<string>, reader, ctor: FakeReadableStream }
}

describe('runtime polyfills', () => {
  it('defines Symbol.dispose / Symbol.asyncDispose only when missing with standard descriptors', () => {
    const created: Record<string, symbol> = {}
    const fakeSymbol = {
      for: vi.fn((key: string) => {
        created[key] ??= Symbol(key)
        return created[key]
      }),
      asyncIterator: Symbol.asyncIterator,
    } as unknown as SymbolConstructor
    installRuntimePolyfills({ Symbol: fakeSymbol })
    for (const name of ['dispose', 'asyncDispose'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(fakeSymbol, name)
      expect(descriptor?.value).toBe(fakeSymbol.for(`Symbol.${name}`))
      expect(descriptor?.writable).toBe(false)
      expect(descriptor?.enumerable).toBe(false)
      expect(descriptor?.configurable).toBe(false)
    }
    const disposed: string[] = []
    const disposeSymbol = (fakeSymbol as unknown as Record<string, symbol>).dispose as symbol
    const resource = { [disposeSymbol]: () => { disposed.push('ok') } }
    resource[disposeSymbol]()
    expect(disposed).toEqual(['ok'])
  })

  it('installs ReadableStream async iteration and cancels + releases on completion, break and error', async () => {
    const complete = makeFakeStream({ chunks: ['a', 'b'] })
    installRuntimePolyfills({ ReadableStream: complete.ctor as unknown as typeof ReadableStream })
    const values: string[] = []
    for await (const chunk of complete.stream) values.push(chunk)
    expect(values).toEqual(['a', 'b'])
    expect(complete.reader.cancel).toHaveBeenCalledTimes(1)
    expect(complete.reader.releaseLock).toHaveBeenCalledTimes(1)

    const early = makeFakeStream({ chunks: ['a', 'b', 'c'] })
    installRuntimePolyfills({ ReadableStream: early.ctor as unknown as typeof ReadableStream })
    const first: string[] = []
    for await (const chunk of early.stream) {
      first.push(chunk)
      break
    }
    expect(first).toEqual(['a'])
    expect(early.reader.cancel).toHaveBeenCalledTimes(1)
    expect(early.reader.releaseLock).toHaveBeenCalledTimes(1)

    const failing = makeFakeStream({ error: new Error('stream boom') })
    installRuntimePolyfills({ ReadableStream: failing.ctor as unknown as typeof ReadableStream })
    await expect((async () => {
      for await (const _chunk of failing.stream) {
        // unreachable
      }
    })()).rejects.toThrow('stream boom')
    expect(failing.reader.cancel).toHaveBeenCalledTimes(1)
    expect(failing.reader.releaseLock).toHaveBeenCalledTimes(1)
  })

  it('installs Promise.withResolvers preserving subclasses', async () => {
    class FakePromise extends Promise<unknown> {}
    Object.defineProperty(FakePromise, 'withResolvers', { value: undefined, writable: true, configurable: true })
    installRuntimePolyfills({ Promise: FakePromise as unknown as PromiseConstructor })
    const withResolvers = (FakePromise as unknown as {
      withResolvers: <T>() => { promise: Promise<T>; resolve(value: T | PromiseLike<T>): void; reject(reason?: unknown): void }
    }).withResolvers
    const { promise, resolve } = withResolvers<number>()
    expect(promise).toBeInstanceOf(FakePromise)
    resolve(42)
    expect(await promise).toBe(42)
    const rejected = withResolvers<number>()
    rejected.reject(new Error('nope'))
    await expect(rejected.promise).rejects.toThrow('nope')
  })

  it('installs AbortSignal.any for iterables, dedupes, handles empty/already-aborted and cleans listeners', () => {
    const FakeAbortSignal = class {
      aborted = false
      reason: unknown = undefined
      readonly listeners = new Map<string, Set<{ fn: (event: unknown) => void; once: boolean }>>()
      addEventListener(type: string, fn: (event: unknown) => void, options?: { once?: boolean }): void {
        const set = this.listeners.get(type) ?? new Set()
        set.add({ fn, once: options?.once === true })
        this.listeners.set(type, set)
      }
      removeEventListener(type: string, fn: (event: unknown) => void): void {
        const set = this.listeners.get(type)
        if (set === undefined) return
        for (const listener of [...set]) if (listener.fn === fn) set.delete(listener)
      }
      listenerCount(type = 'abort'): number { return this.listeners.get(type)?.size ?? 0 }
      abort(reason?: unknown): void {
        if (this.aborted) return
        this.aborted = true
        this.reason = reason
        for (const listener of [...(this.listeners.get('abort') ?? [])]) {
          if (listener.once) this.removeEventListener('abort', listener.fn)
          listener.fn({ type: 'abort', target: this })
        }
      }
    }
    const FakeCtrl = class {
      readonly signal: InstanceType<typeof FakeAbortSignal>
      constructor() { this.signal = new FakeAbortSignal() }
      abort(reason?: unknown): void { this.signal.abort(reason) }
    }
    installRuntimePolyfills({
      AbortSignal: FakeAbortSignal as unknown as typeof AbortSignal,
      AbortController: FakeCtrl as unknown as typeof AbortController,
    })
    const anyFn = (FakeAbortSignal as unknown as {
      any: (signals: Iterable<InstanceType<typeof FakeAbortSignal>>) => InstanceType<typeof FakeAbortSignal>
    }).any

    const empty = anyFn([])
    expect(empty.aborted).toBe(false)

    const original = new FakeCtrl()
    original.abort('already')
    const second = new FakeCtrl()
    second.abort('second')
    const untouched = new FakeCtrl()
    const immediate = anyFn([untouched.signal, original.signal, second.signal])
    expect(immediate.aborted).toBe(true)
    expect(immediate.reason).toBe('already')
    expect(untouched.signal.listenerCount()).toBe(0)

    const a = new FakeCtrl()
    const b = new FakeCtrl()
    const combined = anyFn([a.signal, a.signal, b.signal])
    expect(a.signal.listenerCount()).toBe(1)
    expect(b.signal.listenerCount()).toBe(1)
    b.abort('b-first')
    expect(combined.aborted).toBe(true)
    expect(combined.reason).toBe('b-first')
    expect(a.signal.listenerCount()).toBe(0)
    expect(b.signal.listenerCount()).toBe(0)
    a.abort('late')
    expect(combined.reason).toBe('b-first')
  })

  it('leaves native APIs untouched when they already exist', () => {
    const existingDispose = Symbol('existing-dispose')
    const existingAsyncDispose = Symbol('existing-async-dispose')
    const fakeSymbol = {
      for: vi.fn(),
      dispose: existingDispose,
      asyncDispose: existingAsyncDispose,
      asyncIterator: Symbol.asyncIterator,
    }
    class ExistingPromise extends Promise<unknown> {}
    const existingWithResolvers = vi.fn()
    Object.defineProperty(ExistingPromise, 'withResolvers', { value: existingWithResolvers, configurable: true })
    const existingAny = vi.fn()
    const existingTimeout = vi.fn()
    const realFnToString = Function.prototype.toString
    class ExistingSignal {
      static any = existingAny
      static timeout = existingTimeout
    }
    const existingCanParse = vi.fn()
    class ExistingURL { static canParse = existingCanParse }
    const existingFnToString = vi.fn(function (this: unknown) {
      if (this === Object) return 'function Object() { [native code] }'
      if (this === Array) return 'function Array() { [native code] }'
      return realFnToString.call(this)
    })
    class ExistingFunction {}
    Object.defineProperty(ExistingFunction.prototype, 'toString', {
      value: existingFnToString,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    class ExistingStream { getReader() {} }
    const existingIterator = async function* () {}
    Object.defineProperty(ExistingStream.prototype, Symbol.asyncIterator, { value: existingIterator, configurable: true })
    installRuntimePolyfills({
      Symbol: fakeSymbol as unknown as SymbolConstructor,
      Promise: ExistingPromise as unknown as PromiseConstructor,
      AbortSignal: ExistingSignal as unknown as typeof AbortSignal,
      ReadableStream: ExistingStream as unknown as typeof ReadableStream,
      URL: ExistingURL as unknown as typeof URL,
      Function: ExistingFunction as unknown as FunctionConstructor,
      Object,
      Array,
    })
    expect((fakeSymbol as unknown as Record<string, symbol>).dispose).toBe(existingDispose)
    expect((fakeSymbol as unknown as Record<string, symbol>).asyncDispose).toBe(existingAsyncDispose)
    expect(fakeSymbol.for).not.toHaveBeenCalled()
    expect((ExistingPromise as unknown as { withResolvers: unknown }).withResolvers).toBe(existingWithResolvers)
    expect((ExistingSignal as unknown as { any: unknown }).any).toBe(existingAny)
    expect((ExistingSignal as unknown as { timeout: unknown }).timeout).toBe(existingTimeout)
    expect((ExistingURL as unknown as { canParse: unknown }).canParse).toBe(existingCanParse)
    expect(ExistingFunction.prototype.toString).toBe(existingFnToString)
    expect((ExistingStream.prototype as unknown as Record<symbol, unknown>)[Symbol.asyncIterator]).toBe(existingIterator)
  })

  it('normalizes WebKit/Firefox multiline Function.prototype.toString only for native Object and Array', () => {
    const realToString = Function.prototype.toString
    class FakeFunction {}
    const multilineToString = function toString(this: unknown): string {
      if (typeof this !== 'function') throw new TypeError('Function.prototype.toString requires a function')
      if (this === Object) return 'function Object() {\n    [native code]\n}'
      if (this === Array) return 'function Array() {\n    [native code]\n}'
      return realToString.call(this)
    }
    Object.defineProperty(FakeFunction.prototype, 'toString', {
      value: multilineToString,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    const env = {
      Function: FakeFunction as unknown as FunctionConstructor,
      Object,
      Array,
    }
    installRuntimePolyfills(env)
    const wrapped = FakeFunction.prototype.toString
    expect(wrapped).not.toBe(multilineToString)
    expect(wrapped.name).toBe('toString')
    expect(wrapped.length).toBe(0)
    expect(wrapped.call(Object)).toBe('function Object() { [native code] }')
    expect(wrapped.call(Array)).toBe('function Array() { [native code] }')

    const forged = new Function('return function Object() {}')() as () => void
    ;(forged as unknown as { toString: () => string }).toString = () => 'function Object() { [native code] }'
    expect(forged.toString()).toBe('function Object() { [native code] }')
    expect(wrapped.call(forged)).not.toContain('[native code]')
    expect(wrapped.call(forged)).toBe('function Object() {}')
    expect(() => wrapped.call({})).toThrow(TypeError)
    expect(wrapped.call(wrapped)).toContain('[native code]')

    // Calling a second time must be idempotent and never double-wrap.
    installRuntimePolyfills(env)
    expect(FakeFunction.prototype.toString).toBe(wrapped)
  })

  it('fixes real @deepseek-ai/dsh-tools schema checks under WebKit/Firefox multiline toString', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(Function.prototype, 'toString')!
    const realToString = originalDescriptor.value as (this: unknown) => string
    const makeTool = () => defineTool({
      name: 'test_tool',
      description: 'test',
      parameters: { path: { type: 'string', required: true } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: async () => 'ok',
    })
    try {
      Object.defineProperty(Function.prototype, 'toString', {
        ...originalDescriptor,
        value: function toString(this: unknown): string {
          if (this === Object) return 'function Object() {\n    [native code]\n}'
          if (this === Array) return 'function Array() {\n    [native code]\n}'
          return realToString.call(this)
        },
      })
      expect(isJsonSchemaRecord({ path: { type: 'string' } })).toBe(false)
      expect(makeTool).toThrow(/parameters must be an object of value schemas/u)

      installRuntimePolyfills()
      expect(isJsonSchemaRecord({ path: { type: 'string' } })).toBe(true)
      expect(isPlainJsonArray([1, 2])).toBe(true)
      expect(isJsonSchemaRecord(new Date())).toBe(false)
      expect(makeTool().name).toBe('test_tool')
    } finally {
      Object.defineProperty(Function.prototype, 'toString', originalDescriptor)
    }
  })

  it('installs URL.canParse and AbortSignal.timeout when missing', async () => {
    class FakeURL {
      constructor(input: string | URL, base?: string | URL) {
        if (base === undefined) new URL(input)
        else new URL(input, base)
      }
    }
    class FakeSignal {
      aborted = false
      reason: unknown = undefined
    }
    class FakeController {
      readonly signal = new FakeSignal()
      abort(reason?: unknown): void {
        this.signal.aborted = true
        this.signal.reason = reason
      }
    }
    installRuntimePolyfills({
      URL: FakeURL as unknown as typeof URL,
      AbortSignal: FakeSignal as unknown as typeof AbortSignal,
      AbortController: FakeController as unknown as typeof AbortController,
    })
    const canParse = (FakeURL as unknown as { canParse: (url: string, base?: string) => boolean }).canParse
    expect(canParse('https://miuagent.com/about')).toBe(true)
    expect(canParse('/about', 'https://miuagent.com')).toBe(true)
    expect(canParse('not a valid url')).toBe(false)

    const timeout = (FakeSignal as unknown as { timeout: (ms: number) => FakeSignal }).timeout
    expect(() => timeout(-1)).toThrow(TypeError)
    expect(() => timeout(Number.NaN)).toThrow(TypeError)
    const signal = timeout(15)
    expect(signal.aborted).toBe(false)
    await new Promise(resolve => { setTimeout(resolve, 40) })
    expect(signal.aborted).toBe(true)
    expect((signal.reason as { name?: string } | undefined)?.name).toBe('TimeoutError')
  })
})
