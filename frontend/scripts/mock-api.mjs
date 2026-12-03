import { createServer } from 'node:http'

const id = '00000000-0000-4000-8000-000000000001'
const botId = '00000000-0000-4000-8000-000000000002'
const base = '/api/v1/containers/' + id
const disabled = { sql: { state: 'disabled' }, redis: { state: 'disabled' } }
const plan = { id: 'standard-2', cpu: '2', memory: '4Gi', storage: '10Gi' }
const containers = [
  {
    id,
    name: 'ローカルテスト',
    template: 'minecraft',
    capabilities: [
      'logs',
      'files',
      'env',
      'secrets',
      'databases',
      'console',
      'velocity',
      'plugins',
    ],
    plan,
    image: { requested: 'itzg/minecraft-server:java21-jdk', resolved: null },
    desiredState: 'stopped',
    observedState: 'stopped',
    databases: disabled,
    minecraft: {
      version: '1.21.11',
      serverId: 'sample',
      velocityName: 'azcloud-mock-user-sample',
    },
  },
  {
    id: botId,
    name: 'Discord Bot',
    template: 'discord-bot-node',
    capabilities: ['logs', 'files', 'env', 'secrets', 'databases'],
    plan,
    image: {
      requested: 'node:22',
      resolved: 'node@sha256:' + '0'.repeat(64),
    },
    desiredState: 'stopped',
    observedState: 'stopped',
    databases: disabled,
  },
]
const lockedSpec = [
  'image',
  'command',
  'args',
  'mountPath',
  'runAsUser',
  'runAsGroup',
]
const settings = new Map([
  [
    id,
    {
      spec: { env: {} },
      templateConfig: {
        version: '1.21.11',
        serverId: 'sample',
        jvmOpts: '',
        customServerJar: '',
      },
      lockedSpec,
    },
  ],
  [
    botId,
    {
      spec: {
        image: 'node:22',
        command: ['sh', '-c', 'cd /data && npm ci && node .'],
        args: [],
        env: { NODE_ENV: 'production' },
        mountPath: '/data',
        runAsUser: 1000,
        runAsGroup: 1000,
      },
      templateConfig: null,
      lockedSpec: [],
    },
  ],
])
const secrets = new Map([
  [id, { names: [], required: [] }],
  [botId, { names: [], required: ['DISCORD_TOKEN'] }],
])
const catalog = {
  plans: [plan],
  templates: [
    {
      id: 'minecraft',
      kind: 'managed',
      label: 'Minecraft (Paper)',
      description: 'Velocity に接続する Paper サーバー',
      capabilities: ['console', 'velocity', 'plugins'],
      lockedSpec,
      minecraft: {
        versions: [
          { version: '1.21.11', imageTag: 'java21-jdk', paperBuild: 132 },
        ],
      },
    },
    {
      id: 'discord-bot-node',
      kind: 'preset',
      label: 'Discord Bot (Node.js)',
      description: '/data に置いたコードを npm ci して起動します。',
      spec: {
        image: 'node:22',
        command: ['sh', '-c', 'cd /data && npm ci && node .'],
        mountPath: '/data',
      },
      secretEnvNames: ['DISCORD_TOKEN'],
    },
  ],
  images: {
    allowedRepositories: ['node', 'python', 'ghcr.io/actions/actions-runner'],
  },
  databases: Object.fromEntries(
    ['mysql', 'mariadb', 'redis'].map((engine) => [
      engine,
      { defaultImage: engine + ':latest', allowedRepositories: [engine] },
    ]),
  ),
}
async function body(request) {
  let text = ''
  for await (const chunk of request) text += chunk
  return text ? JSON.parse(text) : {}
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
      if (pathname === '/api/v1/catalog') return json(response, 200, catalog)
      if (pathname === '/api/v1/containers')
        return json(response, 200, containers)
      const item = containers.find(
        (entry) => pathname === '/api/v1/containers/' + entry.id,
      )
      if (item) return json(response, 200, item)
      const match =
        /^\/api\/v1\/containers\/([0-9a-f-]{36})\/(settings|secrets|databases)$/.exec(
          pathname,
        )
      if (match?.[2] === 'settings' && settings.has(match[1]))
        return json(response, 200, settings.get(match[1]))
      if (match?.[2] === 'secrets' && secrets.has(match[1])) {
        const { names, required } = secrets.get(match[1])
        return json(response, 200, {
          names,
          missing: required.filter((name) => !names.includes(name)),
        })
      }
      if (match?.[2] === 'databases') return json(response, 200, disabled)
      if (pathname === base + '/plugin-presets')
        return json(response, 200, presets)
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

    const settingsMatch =
      /^\/api\/v1\/containers\/([0-9a-f-]{36})\/settings$/.exec(pathname)
    if (
      settingsMatch &&
      request.method === 'PATCH' &&
      settings.has(settingsMatch[1])
    ) {
      const current = settings.get(settingsMatch[1])
      const input = await body(request)
      const next = {
        ...current,
        spec: { ...current.spec, ...input.spec },
        templateConfig: current.templateConfig && {
          ...current.templateConfig,
          ...input.templateConfig,
        },
      }
      settings.set(settingsMatch[1], next)
      return json(response, 200, next)
    }
    const secretMatch =
      /^\/api\/v1\/containers\/([0-9a-f-]{36})\/secrets\/([A-Za-z_][A-Za-z0-9_]*)$/.exec(
        pathname,
      )
    if (secretMatch && secrets.has(secretMatch[1])) {
      const entry = secrets.get(secretMatch[1])
      const name = secretMatch[2]
      if (request.method === 'PUT') {
        await body(request)
        if (!entry.names.includes(name)) entry.names.push(name)
        return response.writeHead(204).end()
      }
      if (request.method === 'DELETE') {
        entry.names = entry.names.filter((item) => item !== name)
        return response.writeHead(204).end()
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
