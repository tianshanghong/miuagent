/** Client IP extraction and network-prefix masking (IPv4 /24, IPv6 /48). */

export type IpMode = 'cf' | 'node'

export interface ClientIpOptions {
  /** Cloudflare entry trusts only CF-Connecting-IP; Node trusts its socket or configured proxy hops. */
  readonly mode: IpMode
  /** Real TCP peer address, available in the Node.js entry. */
  readonly remoteAddress?: string | undefined
  /** Number of trusted reverse-proxy hops; 0 (default) ignores X-Forwarded-For entirely. */
  readonly trustProxyHops?: number | undefined
}

type HeaderSource = Headers | Readonly<Record<string, string | undefined>>

function headerValue(headers: HeaderSource, name: string): string | undefined {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.get(name) ?? undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

/** Normalize IPv4 textual form; returns undefined if invalid. */
function normalizeIpv4(raw: string): string | undefined {
  const parts = raw.split('.')
  if (parts.length !== 4) return undefined
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const value = Number(part)
    if (value > 255) return undefined
    octets.push(value)
  }
  return octets.join('.')
}

/** Expand IPv6 into eight 16-bit groups; returns undefined if invalid. */
function expandIpv6(raw: string): number[] | undefined {
  let input = raw.toLowerCase()
  // Embedded IPv4 tail, e.g. ::ffff:192.0.2.1
  const lastColon = input.lastIndexOf(':')
  if (lastColon !== -1 && input.slice(lastColon + 1).includes('.')) {
    const v4 = normalizeIpv4(input.slice(lastColon + 1))
    if (v4 === undefined) return undefined
    const [a, b, c, d] = v4.split('.').map(Number) as [number, number, number, number]
    input = `${input.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  if (input.includes(':::')) return undefined
  const halves = input.split('::')
  if (halves.length > 2) return undefined
  const parse = (part: string): number[] => part === '' ? [] : part.split(':').map(group => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return NaN
    return Number.parseInt(group, 16)
  })
  const left = parse(halves[0] ?? '')
  const right = halves.length === 2 ? parse(halves[1] ?? '') : []
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined
  const zeros = 8 - left.length - right.length
  if (zeros < 1) return undefined
  return [...left, ...new Array<number>(zeros).fill(0), ...right]
}

/** Normalize one textual IP (unwrapping brackets, ports, and IPv4-mapped IPv6). */
export function normalizeIp(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  let value = raw.trim()
  if (value.length === 0) return undefined
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).trim()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end === -1) return undefined
    value = value.slice(1, end)
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) {
    value = value.slice(0, value.lastIndexOf(':'))
  } else if (value.includes('%')) {
    value = value.slice(0, value.indexOf('%'))
  }
  const v4 = normalizeIpv4(value)
  if (v4 !== undefined) return v4
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value)
  if (mapped !== null) return normalizeIpv4(mapped[1] as string)
  const groups = expandIpv6(value)
  if (groups === undefined) return undefined
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    const high = groups[6] as number
    const low = groups[7] as number
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
  }
  return groups.map(group => group.toString(16)).join(':')
}

/** Mask an IP to its rate-limit prefix: IPv4 /24, IPv6 /48. */
export function maskIpPrefix(ip: string): string {
  const normalized = normalizeIp(ip)
  if (normalized === undefined) return 'unknown/0'
  if (!normalized.includes(':')) {
    const octets = normalized.split('.')
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`
  }
  const groups = normalized.split(':')
  return `${groups.slice(0, 3).join(':')}::/48`
}

/**
 * Extract the client IP under the deployment's trust policy.
 *
 * Cloudflare mode reads only CF-Connecting-IP. Node mode reads the real TCP
 * socket address by default and ignores X-Forwarded-For unless trustProxyHops
 * is explicitly positive, in which case it walks from the right by that hop
 * count (the leftmost attacker-controlled entries are never selected).
 */
export function extractClientIp(headers: HeaderSource, options: ClientIpOptions): string | undefined {
  if (options.mode === 'cf') {
    return normalizeIp(headerValue(headers, 'cf-connecting-ip'))
  }
  const hops = Math.max(0, Math.trunc(options.trustProxyHops ?? 0))
  if (hops > 0) {
    const raw = headerValue(headers, 'x-forwarded-for')
    if (raw !== undefined) {
      const entries = raw.split(',').map(entry => entry.trim()).filter(entry => entry.length > 0)
      if (entries.length >= hops) {
        // entries.length >= hops guarantees index >= 0; with fewer entries
        // than trusted hops we cannot identify a trustworthy client entry.
        const forwarded = normalizeIp(entries[entries.length - hops])
        if (forwarded !== undefined) return forwarded
      }
    }
  }
  return normalizeIp(options.remoteAddress)
}
