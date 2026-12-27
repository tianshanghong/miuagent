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

export type EarlyAccessInterest = 'managed_credits' | 'cloud_sandbox'
export type EarlyAccessLocale = 'en' | 'zh'

/** Build the locale-specific early-access form URL for an interest probe. */
export function buildEarlyAccessUrl(
  interest: EarlyAccessInterest,
  locale: EarlyAccessLocale = 'en',
): string {
  const base = locale === 'zh' ? EARLY_ACCESS_FORM_BASE_URLS.zh : EARLY_ACCESS_FORM_BASE_URLS.en
  return `${base}?interest=${encodeURIComponent(interest)}`
}
