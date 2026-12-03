import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Database } from './db.ts'
import { ApiError } from './errors.ts'
import { RateLimit } from './limits.ts'
import { transaction } from './container-store.ts'

export interface DiscordConfig {
  clientId: string
  clientSecret: string
  callback: URL
  guildId: string
  allowedRoles: ReadonlySet<string>
  sessionSeconds: number
}

const stateCookie = '__Host-azcloud-state'
const sessionCookie = '__Host-azcloud-session'
const cookie = { path: '/', secure: true, httpOnly: true, sameSite: 'Lax' } as const
const newToken = () => randomBytes(32).toString('base64url')
const hash = (token: string) => createHash('sha256').update(token).digest('hex')
const tokenPattern = /^[A-Za-z0-9_-]{43}$/

async function discordJson(response: Response, code: string): Promise<unknown> {
  if (response.status === 429 || response.status >= 500) {
    throw new ApiError(503, 'discord_unavailable', 'Discord is temporarily unavailable')
  }
  if (!response.ok) throw new ApiError(403, code, 'Discord authorization was denied')
  return response.json()
}

function clientAddress(c: Context, header?: string) {
  // Use a proxy header only when the deployment says the proxy sets it.
  const forwarded = header ? c.req.header(header)?.split(',')[0]?.trim() : undefined
  if (forwarded) return forwarded.slice(0, 64)
  const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming
  return incoming?.socket.remoteAddress ?? 'unknown'
}

export interface AuthEnvironment {
  Variables: { user: { id: string; username: string }; sessionExpiresAt: Date; sessionTokenHash: string }
}

export function authRoutes(config: DiscordConfig, db: Database, request = fetch, clientIpHeader?: string) {
  const app = new Hono<AuthEnvironment>()
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })

  // Limit OAuth requests per client and in total, which also bounds calls to Discord.
  const oauthLimit = new RateLimit(60_000, 20, 600)
  // Matches /auth/discord and /auth/discord/callback.
  app.use('/auth/discord/*', async (c, next) => {
    oauthLimit.hit(clientAddress(c, clientIpHeader))
    await next()
  })

  app.get('/auth/discord', (c) => {
    const state = newToken()
    setCookie(c, stateCookie, state, { ...cookie, maxAge: 600 })
    const url = new URL('https://discord.com/oauth2/authorize')
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.callback.href,
      response_type: 'code',
      scope: 'identify guilds.members.read',
      state,
    }).toString()
    return c.redirect(url.href)
  })

  app.get('/auth/discord/callback', async (c) => {
    const state = c.req.query('state') ?? ''
    const expected = getCookie(c, stateCookie) ?? ''
    deleteCookie(c, stateCookie, cookie)
    if (!tokenPattern.test(state) || !tokenPattern.test(expected)
      || !timingSafeEqual(Buffer.from(state), Buffer.from(expected))) {
      throw new ApiError(400, 'invalid_state', 'Invalid OAuth state')
    }
    if (c.req.query('error')) throw new ApiError(403, 'oauth_denied', 'Discord authorization was denied')
    const code = c.req.query('code')
    if (!code) throw new ApiError(400, 'missing_code', 'Missing authorization code')

    const token = await discordJson(await request('https://discord.com/api/oauth2/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: 'authorization_code',
        redirect_uri: config.callback.href,
        code,
      }),
      signal: AbortSignal.timeout(10000),
    }), 'invalid_code') as { access_token?: unknown }
    if (typeof token?.access_token !== 'string' || !token.access_token) {
      throw new ApiError(503, 'discord_unavailable', 'Discord returned an invalid token')
    }
    const bearer = { Authorization: `Bearer ${token.access_token}` }
    const [userResponse, memberResponse] = await Promise.all([
      request('https://discord.com/api/v10/users/@me', { headers: bearer, signal: AbortSignal.timeout(10000) }),
      request(`https://discord.com/api/v10/users/@me/guilds/${config.guildId}/member`,
        { headers: bearer, signal: AbortSignal.timeout(10000) }),
    ])
    const user = await discordJson(userResponse, 'discord_access_denied') as { id?: unknown; username?: unknown }
    const member = await discordJson(memberResponse, 'guild_access_denied') as { roles?: unknown; user?: { id?: unknown } }
    if (!Array.isArray(member?.roles)
      || !member.roles.some((role) => typeof role === 'string' && config.allowedRoles.has(role))
      || typeof user?.id !== 'string' || !/^\d{1,32}$/.test(user.id) || typeof user.username !== 'string'
      || (member.user?.id !== undefined && member.user.id !== user.id)) {
      throw new ApiError(403, 'guild_access_denied', 'The required Discord role is missing')
    }

    const { id, username } = user
    const session = newToken()
    const previous = getCookie(c, sessionCookie) ?? ''
    await transaction(db, async (conn) => {
      await conn.query('INSERT INTO users (id, username) VALUES (?, ?) ON DUPLICATE KEY UPDATE username = VALUES(username)',
        [id, username])
      await conn.query('DELETE FROM sessions WHERE token_hash = ? AND user_id = ?', [hash(previous), id])
      await conn.query('INSERT INTO sessions VALUES (?, ?, TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(6)))',
        [hash(session), id, config.sessionSeconds])
    })
    setCookie(c, sessionCookie, session, { ...cookie, maxAge: config.sessionSeconds })
    return c.redirect('/')
  })

  app.use('/api/v1/*', async (c, next) => {
    const session = getCookie(c, sessionCookie) ?? ''
    if (tokenPattern.test(session)) {
      const result = await db.query<{ id: string; username: string; expires_at: Date }>(`
        SELECT users.id, users.username, sessions.expires_at FROM sessions
        JOIN users ON users.id = sessions.user_id
        WHERE token_hash = ? AND expires_at > UTC_TIMESTAMP(6)
      `, [hash(session)])
      if (result.rows[0]) {
        const { id, username, expires_at } = result.rows[0]
        if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.req.header('Origin') !== config.callback.origin) {
          throw new ApiError(403, 'invalid_origin', 'Request origin is not allowed')
        }
        c.set('user', { id, username })
        c.set('sessionExpiresAt', expires_at)
        c.set('sessionTokenHash', hash(session))
        return next()
      }
    }
    throw new ApiError(401, 'unauthenticated', 'Login required')
  })

  app.get('/api/v1/me', (c) => c.json(c.get('user')))

  app.post('/auth/logout', async (c) => {
    if (c.req.header('Origin') !== config.callback.origin) {
      throw new ApiError(403, 'invalid_origin', 'Request origin is not allowed')
    }
    const session = getCookie(c, sessionCookie) ?? ''
    if (tokenPattern.test(session)) {
      await db.query('DELETE FROM sessions WHERE token_hash = ?', [hash(session)])
    }
    deleteCookie(c, sessionCookie, cookie)
    return c.body(null, 204)
  })

  return app
}
