/** Pure WebCrypto SHA-256 proof-of-work shared by Node, Workers, and browser code. */

const encoder = new TextEncoder()

export function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

export async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  return toHex(await sha256(data))
}

/** Whether the first `difficulty` bits of a SHA-256 digest are zero. */
export function hasLeadingZeroBits(digest: Uint8Array, difficulty: number): boolean {
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 256) return false
  const fullBytes = Math.floor(difficulty / 8)
  const remainingBits = difficulty % 8
  for (let i = 0; i < fullBytes; i++) {
    if (digest[i] !== 0) return false
  }
  if (remainingBits === 0) return true
  if (digest.length <= fullBytes) return false
  const mask = (0xff << (8 - remainingBits)) & 0xff
  return (digest[fullBytes]! & mask) === 0
}

function aborted(): Error {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * Find a solution whose `nonce:solution` SHA-256 digest has `difficulty`
 * leading zero bits. Solves the same difficulty with the same WebCrypto digest
 * that the verifier uses.
 */
export async function solvePow(nonce: string, difficulty: number, signal?: AbortSignal): Promise<string> {
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 64) {
    throw new RangeError('difficulty must be an integer between 0 and 64')
  }
  for (let counter = 0; ; counter++) {
    if ((counter & 0x3f) === 0 && signal?.aborted === true) throw aborted()
    const solution = counter.toString(36)
    const digest = await sha256(`${nonce}:${solution}`)
    if (hasLeadingZeroBits(digest, difficulty)) return solution
  }
}

/** Verify a PoW solution against the exact digest definition used by solvePow. */
export async function verifyPow(nonce: string, difficulty: number, solution: string): Promise<boolean> {
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 64) return false
  if (typeof solution !== 'string' || solution.length === 0 || solution.length > 64) return false
  const digest = await sha256(`${nonce}:${solution}`)
  return hasLeadingZeroBits(digest, difficulty)
}
