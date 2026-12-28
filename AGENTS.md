# AGENTS.md

This repository is a public, fork-friendly open-source project. Humans and AI coding assistants must follow these engineering guards.

## Repository Boundaries

- Never modify `node_modules/@deepseek-ai/*`; upstream packages are read-only dependencies.
- Never commit, require, or rely on untracked local files such as `wrangler.prod.jsonc`, real API tokens, or private production quota values.
- A clean `git clone` must run `npm test` successfully without any private configuration.

## Security & Runtime Invariants

- Preserve the browser-local trust model: the private IndexedDB vault and sentinel-only VFS are physically isolated, so agent-visible tools never read real credentials.
- Preserve origin-bound MCP credentials and SSRF = 0 in the gateway: never fetch arbitrary third-party URLs on behalf of users.
- Every HTML response must include `charset=utf-8`.

## Public Surface Sync

When adding user-visible capabilities or new internal gateway routes, update and verify:

- `public/index.html` and `public/zh/index.html`: zero literal `<script` tags, top-bar `#anchor` order matches document sections, WCAG AA contrast `>= 4.5:1`, concise non-truncated meta descriptions.
- `public/llms.txt`: standard `llmstxt.org` Markdown link format, at most 20 non-empty lines.
- `public/robots.txt`: disallow internal or proxy API routes, but never block `/app`.
- `README.md` and `README.zh-CN.md`: user-facing capabilities and trust boundaries only, with no internal milestone IDs such as `V2.x`.

## Companion Extension

- Production packaging must bind a single HTTPS origin in both `content_scripts` and `ALLOWED_APP_ORIGINS`.
- `extension/manifest.json` `description` must stay within 132 characters.

## Pre-Commit Verification

Run before committing:

- `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`
- `npm test`
- `npm run build`
- `npm run deploy:cf:dry`
- For runtime, UI, or route changes, also run `npm run test:e2e`.
- Clean up `test-results/` and `playwright-report/` before finishing.
