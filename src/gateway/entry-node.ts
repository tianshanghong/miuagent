/** Node.js entry: local development and single-instance China/Hong Kong deployment. */
import { existsSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { Context } from 'hono'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createGatewayApp, resolveGatewayConfig } from './app.ts'

const port = Number(process.env.PORT ?? 8787)
const hostname = process.env.HOST ?? '0.0.0.0'
const publicDir = resolve(process.cwd(), 'dist', 'public')

const app = createGatewayApp(resolveGatewayConfig(process.env, { ipMode: 'node' }))

if (existsSync(publicDir)) {
  const registerRoute = (path: string, handler: (c: Context) => Response | Promise<Response>): void => {
    app.on('GET', path, handler)
    app.on('HEAD', path, handler)
  }
  const redirectTo = (target: string) => (c: Context): Response | Promise<Response> => {
    const url = new URL(c.req.url)
    return c.redirect(`${url.origin}${target}${url.search}`, 301)
  }
  const serveHtmlFile = (relativePath: string) => (c: Context): Response | Promise<Response> => {
    const file = resolve(publicDir, relativePath)
    if (!existsSync(file)) return c.notFound()
    return c.html(readFileSync(file, 'utf8'))
  }
  registerRoute('/about', redirectTo('/'))
  registerRoute('/about/', redirectTo('/'))
  registerRoute('/about/zh', redirectTo('/zh'))
  registerRoute('/about/zh/', redirectTo('/zh'))
  const serveHome = (c: Context): Response | Promise<Response> => {
    const url = new URL(c.req.url)
    if (url.searchParams.get('lang')?.toLowerCase() === 'zh') {
      const params = new URLSearchParams(url.searchParams)
      params.delete('lang')
      const query = params.toString()
      return c.redirect(`${url.origin}/zh${query === '' ? '' : `?${query}`}`, 301)
    }
    return serveHtmlFile('index.html')(c)
  }
  registerRoute('/', serveHome)
  registerRoute('/zh', serveHtmlFile('zh/index.html'))
  registerRoute('/zh/', redirectTo('/zh'))
  registerRoute('/app', serveHtmlFile('app/index.html'))
  registerRoute('/app/', serveHtmlFile('app/index.html'))
  registerRoute('/skills/pstack', serveHtmlFile('skills/pstack/index.html'))
  registerRoute('/skills/pstack/', redirectTo('/skills/pstack'))
  registerRoute('/skills/humanizer', serveHtmlFile('skills/humanizer/index.html'))
  registerRoute('/skills/humanizer/', redirectTo('/skills/humanizer'))
  const root = relative(process.cwd(), publicDir) || '.'
  app.get('*', serveStatic({ root, index: 'index.html' }))
  app.on('HEAD', '*', serveStatic({ root, index: 'index.html' }))
} else {
  console.warn(`dsh-web: ${publicDir} is missing; run "npm run build" to build the web app and run "npm run pack:vfs" for the VFS image`)
}

serve({
  fetch: (request, env) => app.fetch(request, env as unknown as Record<string, unknown>),
  port,
  hostname,
}, (info) => {
  const mode = process.env.UPSTREAM_MODE === 'deepseek' ? 'deepseek' : 'mock'
  console.log(`dsh-web gateway listening on http://${hostname}:${String(info.port)} (upstream=${mode})`)
})
