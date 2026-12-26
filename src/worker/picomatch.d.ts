declare module 'picomatch' {
  interface PicomatchOptions {
    dot?: boolean
    nocase?: boolean
    [key: string]: unknown
  }
  type Matcher = (input: string) => boolean
  function picomatch(pattern: string | readonly string[], options?: PicomatchOptions): Matcher
  export default picomatch
}
