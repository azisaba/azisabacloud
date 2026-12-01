import { createServer } from 'node:http'

const id = '00000000-0000-4000-8000-000000000001'
const base = '/api/v1/servers/' + id
const server = {
  id,
  name: 'ローカルテスト',
  minecraftVersion: '1.21.11',
  serverId: 'sample',
  velocityName: 'azcloud-mock-user-sample',
  desiredState: 'stopped',
  observedState: 'stopped',
  databases: { sql: { state: 'disabled' }, redis: { state: 'disabled' } },
}
const presets = [
  'EssentialsX.jar',
  'LuckPerms.jar',
  'ViaVersion.jar',
  'Vault.jar',
]
const files = new Map([
  ['', { type: 'directory', size: 0 }],
  ['plugins', { type: 'directory', size: 0 }],
  ['plugins/EssentialsX.jar', { type: 'file', size: 4096 }],
])
const maxBytes = 64 * 1024 * 1024

function json(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(body))
}

const mock = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost')
    const { pathname } = url
    const path = url.searchParams.get('path') ?? ''
    if (request.method === 'GET') {
      if (pathname === '/api/v1/me')
        return json(response, 200, { id: 'mock-user', username: 'mock-user' })
      if (pathname === '/api/v1/servers') return json(response, 200, [server])
      if (pathname === base) return json(response, 200, server)
      if (pathname === base + '/plugin-presets')
        return json(response, 200, presets)
      if (pathname === base + '/jvm-opts')
        return json(response, 200, { jvmOpts: '' })
      if (pathname === base + '/custom-server-jar')
        return json(response, 200, { customServerJar: '' })
      if (
        pathname === base + '/files' &&
        files.get(path)?.type === 'directory'
      ) {
        const prefix = path ? path + '/' : ''
        const entries = [...files].flatMap(([key, entry]) => {
          if (!key.startsWith(prefix)) return []
          const name = key.slice(prefix.length)
          return name && !name.includes('/') ? [{ name, ...entry }] : []
        })
        return json(response, 200, { type: 'directory', entries })
      }
    }

    if (
      pathname === base + '/files' &&
      request.method === 'POST' &&
      url.searchParams.get('action') === 'install-plugin'
    ) {
      if (!presets.includes(path))
        return json(response, 404, {
          code: 'not_found',
          message: 'Preset not found',
        })
      const destination = 'plugins/' + path
      if (files.has(destination))
        return json(response, 409, {
          code: 'path_exists',
          message: 'A file or directory with that name already exists',
        })
      files.set(destination, { type: 'file', size: 8192 })
      return response.writeHead(204).end()
    }

    if (pathname === base + '/files' && request.method === 'PUT') {
      const segments = path.split('/')
      if (
        segments.some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            /[\\\x00-\x1f]/.test(part),
        )
      ) {
        return json(response, 400, {
          code: 'invalid_path',
          message: 'Invalid path',
        })
      }
      if (files.get(segments.slice(0, -1).join('/'))?.type !== 'directory') {
        return json(response, 404, {
          code: 'not_found',
          message: 'Directory not found',
        })
      }
      if (files.get(path)?.type === 'directory')
        return json(response, 409, {
          code: 'path_exists',
          message: 'Directory already exists',
        })
      let size = 0
      for await (const chunk of request) size += chunk.length
      if (size > maxBytes)
        return json(response, 413, {
          code: 'file_too_large',
          message: 'File exceeds the upload limit',
        })
      files.set(path, { type: 'file', size })
      return response.writeHead(204).end()
    }

    return json(response, 404, {
      code: 'not_found',
      message: 'Mock route not found',
    })
  } catch {
    if (!response.destroyed && !response.headersSent) {
      json(response, 500, {
        code: 'mock_error',
        message: 'Mock request failed',
      })
    }
  }
})

mock.listen(17310, '127.0.0.1', () => {
  console.log('Mock API listening on http://127.0.0.1:17310')
})
