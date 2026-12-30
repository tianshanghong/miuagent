(() => {
  const STORAGE_KEY = 'miuagent:pending-skill-draft'
  const TTL_MS = 300_000
  const forms = document.querySelectorAll('form[data-skill-draft-form]')
  for (const form of forms) {
    form.addEventListener('submit', () => {
      const textarea = form.querySelector('textarea')
      const text = textarea !== null && typeof textarea.value === 'string' ? textarea.value.trim() : ''
      const skill = form.getAttribute('data-skill-draft-form') ?? ''
      try {
        if (text === '') {
          window.sessionStorage.removeItem(STORAGE_KEY)
          return
        }
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
          text,
          skill,
          expiresAt: Date.now() + TTL_MS,
        }))
      } catch {
        // Storage can be unavailable; fail closed and let the native form submit navigate cleanly.
      }
    })
  }
})()
