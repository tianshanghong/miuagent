/**
 * Browser stand-in for `node:module` when the worker bundle statically pulls a
 * Node-only module path. Reaching createRequire in the browser fails loud.
 */
export const createRequire = (): never => {
  throw new Error('node:module is not available in the browser')
}

export type LoadHookContext = never
