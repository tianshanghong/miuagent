/**
 * Early-access interest links for the two zero-backend commercial probes
 * (free-quota exhaustion and Cloud Sandbox Pro). This module is the single
 * source of the official Tally form URLs; pages and plugins import or read it
 * through the page-shell bridge instead of copying literals.
 */

export const EARLY_ACCESS_FORM_BASE_URLS = {
  en: 'https://tally.so/r/zEeaJg',
  zh: 'https://tally.so/r/M159dl',
} as const

export const FEEDBACK_FORM_BASE_URLS = {
  en: 'https://tally.so/r/kb55Wo',
  zh: 'https://tally.so/r/LDXXYl',
} as const

export type EarlyAccessInterest = 'managed_credits' | 'cloud_sandbox'
export type EarlyAccessLocale = 'en' | 'zh'
export type FeedbackSource = 'sidebar_menu'

/** Build the locale-specific early-access form URL for an interest probe. */
export function buildEarlyAccessUrl(
  interest: EarlyAccessInterest,
  locale: EarlyAccessLocale = 'en',
  source?: 'mcp_launch_card',
): string {
  const base = locale === 'zh' ? EARLY_ACCESS_FORM_BASE_URLS.zh : EARLY_ACCESS_FORM_BASE_URLS.en
  const url = `${base}?interest=${encodeURIComponent(interest)}`
  return source === 'mcp_launch_card' ? `${url}&source=mcp_launch_card` : url
}

const FEEDBACK_ORIGIN = 'https://tally.so'
const FEEDBACK_PATHS = new Set(
  Object.values(FEEDBACK_FORM_BASE_URLS).map(base => new URL(base).pathname),
)

/** Whether a URL is an official, credential-free HTTPS feedback form link. */
export function isSafeFeedbackUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false
  if (!/^https:\/\//i.test(value)) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.origin !== FEEDBACK_ORIGIN) return false
    if (url.username !== '' || url.password !== '' || url.hash !== '') return false
    return FEEDBACK_PATHS.has(url.pathname)
  } catch {
    return false
  }
}

/** Build the locale-specific Tally feedback URL for a supported UI source. */
export function buildFeedbackUrl(
  source: FeedbackSource = 'sidebar_menu',
  locale: EarlyAccessLocale = 'en',
): string {
  if (source !== 'sidebar_menu') return ''
  if (locale !== 'en' && locale !== 'zh') return ''
  const base = FEEDBACK_FORM_BASE_URLS[locale]
  const url = `${base}?source=${encodeURIComponent(source)}&lang=${locale}`
  return isSafeFeedbackUrl(url) ? url : ''
}
