export type User = { id: string; username: string }
export type DatabaseEngine = 'mysql' | 'mariadb' | 'redis'
export type DatabaseSlot = 'sql' | 'redis'
export type DatabaseSelection = { engine: DatabaseEngine; image?: string }
export type DatabaseStatus =
  | { state: 'disabled' }
  | {
      state: 'provisioning' | 'ready' | 'error'
      engine: DatabaseEngine
      image: string
      resolvedImage: string | null
    }
export type Databases = Record<DatabaseSlot, DatabaseStatus>
export type ObservedState =
  | 'provisioning'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'deleting'
  | 'error'
export type Server = {
  id: string
  name: string
  minecraftVersion: string
  desiredState: 'stopped' | 'running' | 'deleting'
  observedState: ObservedState
  serverId: string | null
  velocityName: string
  databases: Databases
}
export type Catalog = {
  minecraftVersions: Array<{
    version: string
    imageTag: string
    paperBuild: number
  }>
  plans: Array<{ id: string; cpu: string; memory: string; storage: string }>
  databases: Record<
    DatabaseEngine,
    { defaultImage: string; allowedRepositories: Array<string> }
  >
}
export type OperationKind =
  'create' | 'start' | 'stop' | 'restart' | 'delete' | 'database'
export type Operation = {
  id: string
  serverId: string
  kind: OperationKind
  slot: DatabaseSlot | null
  state: 'pending' | 'running' | 'succeeded' | 'failed'
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  failureReason: string | null
}

let verifiedUser: User | undefined
let sessionRevision = 0

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

function apiPath(path: string) {
  return path.startsWith('/auth/') ? path : '/api/v1' + path
}

function responseError(
  status: number,
  data: { code?: string; message?: string } | null,
  notifyUnauthorized = true,
) {
  if (status === 401) {
    if (notifyUnauthorized) notifySessionEnded()
    else clearSession()
  }
  return new ApiError(
    status,
    data?.code ?? '',
    data?.message ?? `HTTP ${status}`,
  )
}

export function uploadFile(
  path: string,
  file: File,
  onProgress: (bytesSent: number) => void,
  onSent: () => void,
) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', apiPath(path))
    xhr.responseType = 'json'
    xhr.upload.onprogress = (event) => onProgress(event.loaded)
    xhr.upload.onload = onSent
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else reject(responseError(xhr.status, xhr.response))
    }
    xhr.onerror = xhr.onabort = () => reject(new Error('Upload interrupted'))
    xhr.send(file)
  })
}

export async function request(
  path: string,
  init?: RequestInit,
  notifyUnauthorized = true,
) {
  const response = await fetch(apiPath(path), {
    ...init,
    credentials: 'same-origin',
  })
  if (response.ok) return response
  const data = await response.json().catch(() => null)
  throw responseError(response.status, data, notifyUnauthorized)
}

export async function api<T>(
  path: string,
  init?: RequestInit,
  notifyUnauthorized = true,
): Promise<T> {
  const response = await request(path, init, notifyUnauthorized)
  return response.status === 204 ? (undefined as T) : response.json()
}

export function jsonBody(body: unknown, idempotencyKey?: string): RequestInit {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey)
  return { method: 'POST', headers, body: JSON.stringify(body) }
}

export function sessionUser(signal?: AbortSignal) {
  return verifiedUser ?? currentUser(signal)
}

export async function currentUser(signal?: AbortSignal) {
  const revision = sessionRevision
  try {
    const user = await api<User>('/me', { signal }, false)
    signal?.throwIfAborted()
    if (revision !== sessionRevision) return null
    verifiedUser = user
    return user
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null
    throw error
  }
}

export function notifySessionEnded() {
  clearSession()
  window.dispatchEvent(new Event('azisabacloud:unauthorized'))
}

export function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 403)
      return `アクセスが拒否されました。 ${error.message}`
    if (error.status === 404) return '対象が見つかりません。'
    return error.message
  }
  return '通信に失敗しました。もう一度お試しください。'
}

function clearSession() {
  verifiedUser = undefined
  sessionRevision++

  removeStoredOperations('sessionStorage')
  removeStoredOperations('localStorage')
}

export function removeStoredOperations(
  kind: 'localStorage' | 'sessionStorage',
) {
  try {
    const storage = window[kind]
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index)
      if (key?.startsWith('azisabacloud:operations:')) storage.removeItem(key)
    }
  } catch {
    // Storage may be unavailable in a restricted browser context.
  }
}
