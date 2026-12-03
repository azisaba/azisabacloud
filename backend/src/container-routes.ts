import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import type { Connection, Database } from './db.ts'
import type { ApiLimits } from './config.ts'
import { allowedImage, type Catalog, type Engine, type Preset } from './catalog.ts'
import type { AuthEnvironment } from './auth.ts'
import { ApiError } from './errors.ts'
import { defaultSpec, mergeSpec, userSpec, type ContainerSpec, type SpecRules } from './container-spec.ts'
import {
  authorize, baseCapabilities, checkId, containerPlan, containerSpec, enqueue, ensureIdle, idempotent, invalid, optIn,
  publicSlots, slots, templateConfig, transaction, type Capability, type Container, type DatabaseSlot,
  type DatabaseStorage, type Operation, type Placement, type Slot,
} from './container-store.ts'
import { profileOf } from './render.ts'
import { driverFor, type TemplateDriver } from './templates/index.ts'

function object(value: unknown, name = 'Expected a JSON object'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(name)
  return value as Record<string, unknown>
}

async function body(c: Context) {
  return object(await c.req.json().catch(() => { throw invalid('Invalid JSON body') }))
}

function key(c: Context) {
  const value = c.req.header('Idempotency-Key')
  if (!value || !/^[!-~]{1,200}$/.test(value)) throw invalid('A valid Idempotency-Key is required')
  return value
}

function parseSlot(value: string): Slot {
  if (value !== 'sql' && value !== 'redis') throw invalid('Invalid database slot')
  return value
}

function databaseInput(slot: Slot, input: unknown): { engine: Engine; image?: string } {
  const data = object(input)
  const engine = slot === 'redis' && data.engine === undefined ? 'redis' : data.engine
  if (slot === 'sql' ? engine !== 'mysql' && engine !== 'mariadb' : engine !== 'redis') {
    throw invalid('Invalid database engine')
  }
  if (data.image !== undefined && (typeof data.image !== 'string' || data.image.length > 512)) {
    throw invalid('Invalid database image')
  }
  return { engine: engine as Engine, image: data.image }
}

function databaseImage(catalog: Catalog, input: { engine: Engine; image?: string }) {
  const rule = catalog.databases[input.engine]
  const image = input.image ?? rule.defaultImage
  if (!allowedImage(image, rule.allowedRepositories)) {
    throw invalid('Database image must specify an allowed repository and tag or digest')
  }
  return image
}

export const unsupported = (capability: Capability) =>
  new ApiError(400, 'unsupported_capability', `This container does not support ${capability}`)

export function capabilitiesOf(container: Pick<Container, 'template'>): Capability[] {
  return [...baseCapabilities, ...driverFor(container.template)?.capabilities ?? []]
}

export function requireCapability(container: Pick<Container, 'template'>, capability: Capability) {
  if (!capabilitiesOf(container).includes(capability)) throw unsupported(capability)
}

export function specRules(catalog: Catalog, driver: TemplateDriver | undefined): SpecRules {
  return {
    locked: driver?.lockedSpec ?? [],
    reservedEnv: driver?.reservedEnv ?? (() => false),
    allowedRepositories: catalog.images.allowedRepositories,
  }
}

/** Secret names a preset asked for when the container was created. */
export function requiredSecrets(container: Container): string[] {
  if (driverFor(container.template)) return []
  return templateConfig<{ secretEnvNames?: string[] }>(container)?.secretEnvNames ?? []
}

export function publicContainer(container: Container, databases: DatabaseSlot[]) {
  const driver = driverFor(container.template)
  const config = templateConfig(container)
  const spec = containerSpec(container)
  return {
    id: container.id,
    name: container.name,
    template: container.template,
    capabilities: capabilitiesOf(container),
    plan: containerPlan(container),
    image: driver
      ? { requested: driver.image(config), resolved: null }
      : { requested: spec.image ?? '', resolved: container.resolved_image },
    desiredState: container.desired_state,
    observedState: container.observed_state,
    databases: publicSlots(databases),
    ...(driver ? { [driver.id]: driver.publicView(config) } : {}),
  }
}

function settingsView(container: Container) {
  const driver = driverFor(container.template)
  const locked = driver?.lockedSpec ?? []
  return {
    spec: userSpec(containerSpec(container), locked),
    templateConfig: driver ? driver.settings(templateConfig(container)) : null,
    lockedSpec: locked,
  }
}

export function catalogView(catalog: Catalog, drivers: TemplateDriver[]) {
  return {
    plans: catalog.plans,
    templates: [
      ...drivers.flatMap((driver) => {
        const entry = driver.catalogEntry(catalog)
        return entry ? [{
          id: driver.id, kind: 'managed', label: driver.label, description: driver.description,
          capabilities: [...baseCapabilities, ...driver.capabilities], lockedSpec: driver.lockedSpec, ...entry,
        }] : []
      }),
      ...catalog.presets.map((preset) => ({ kind: 'preset', ...preset })),
    ],
    images: catalog.images,
    databases: catalog.databases,
  }
}

function resolveTemplate(catalog: Catalog, value: unknown): { driver?: TemplateDriver; preset?: Preset } {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'string') throw invalid('Invalid template')
  const driver = driverFor(value)
  if (driver && driver.catalogEntry(catalog)) return { driver }
  const preset = catalog.presets.find((entry) => entry.id === value)
  if (preset) return { preset }
  throw invalid('Unknown template')
}

const quotaExceeded = (message: string) => new ApiError(409, 'quota_exceeded', message)

export type Quotas = Pick<ApiLimits, 'containersPerUser' | 'databaseSlotsPerUser'>

// Locks the owner's row so concurrent requests cannot exceed the quota together.
async function checkQuota(conn: Connection, owner: string, quotas: Quotas, containers: number, databaseSlots: number) {
  await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [owner])
  if (containers) {
    const { rows: [count] } = await conn.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM containers WHERE owner_id = ? AND deleted_at IS NULL', [owner],
    )
    if (Number(count.total) + containers > quotas.containersPerUser) {
      throw quotaExceeded(`You can own up to ${quotas.containersPerUser} containers`)
    }
  }
  if (databaseSlots) {
    const { rows: [count] } = await conn.query<{ total: number }>(`
      SELECT COUNT(*) AS total FROM database_slots d JOIN containers c ON c.id = d.container_id
      WHERE c.owner_id = ? AND c.deleted_at IS NULL
    `, [owner])
    if (Number(count.total) + databaseSlots > quotas.databaseSlotsPerUser) {
      throw quotaExceeded(`Your containers can use up to ${quotas.databaseSlotsPerUser} databases in total`)
    }
  }
}

export function containerRoutes(
  db: Database, catalog: Catalog, placement: Placement, databaseStorage: DatabaseStorage | undefined, quotas: Quotas,
) {
  const app = new Hono<AuthEnvironment>()

  app.get('/containers', async (c) => {
    const { rows } = await db.query<Container>(`
      SELECT * FROM containers c WHERE deleted_at IS NULL AND (owner_id = ? OR EXISTS (
        SELECT 1 FROM container_permissions p WHERE p.container_id = c.id AND user_id = ? AND permission = 'read'
      )) ORDER BY name, id
    `, [c.get('user').id, c.get('user').id])
    if (!rows.length) return c.json([])
    const databases = await db.query<DatabaseSlot & { container_id: string }>(
      'SELECT * FROM database_slots WHERE container_id IN (' + rows.map(() => '?').join(', ') + ')',
      rows.map((container) => container.id),
    )
    const byContainer = new Map<string, DatabaseSlot[]>()
    for (const row of databases.rows) {
      const list = byContainer.get(row.container_id) ?? []
      list.push(row)
      byContainer.set(row.container_id, list)
    }
    return c.json(rows.map((container) => publicContainer(container, byContainer.get(container.id) ?? [])))
  })

  app.get('/containers/:id', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'read')
    return c.json(publicContainer(container, await slots(db, container.id)))
  })

  app.post('/containers', async (c) => {
    const { id: user, username } = c.get('user')
    const input = await body(c)
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw invalid('Invalid container name')
    if (typeof input.planId !== 'string') throw invalid('planId is required')
    const { driver, preset } = resolveTemplate(catalog, input.template)
    if (!driver && input.templateConfig !== undefined) throw invalid('templateConfig requires a managed template')
    const base: ContainerSpec = preset ? { ...defaultSpec, ...preset.spec, env: { ...preset.spec.env } } : defaultSpec
    const spec = mergeSpec(base, input.spec, specRules(catalog, driver))
    const databases = input.databases === undefined ? {} : object(input.databases)
    const selections = Object.keys(databases).sort().map((value) => {
      const slot = parseSlot(value)
      return { slot, ...databaseInput(slot, databases[slot]) }
    })
    const fingerprint = JSON.stringify([name, input.planId, input.template ?? null, input.spec ?? null,
      input.templateConfig ?? null, selections])
    const operationId = await transaction(db, (conn) => idempotent(conn, user, 'container:create', key(c), fingerprint, async () => {
      const plan = catalog.plans.find((entry) => entry.id === input.planId)
      if (!plan) throw invalid('Unknown plan')
      await checkQuota(conn, user, quotas, 1, selections.length)
      const id = randomUUID()
      const config = driver
        ? driver.create(input.templateConfig ?? {}, { catalog, containerId: id, placement, owner: { id: user, username } })
        : preset ? { secretEnvNames: preset.secretEnvNames } : null
      const template = driver?.id ?? preset?.id ?? null
      const namespace = placement.namespaces[profileOf({ template } as Container).security]
      await conn.query(`
        INSERT INTO containers (
          id, owner_id, name, template, namespace, resource_name, storage_class, plan, spec, template_config,
          desired_state, observed_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stopped', 'provisioning')
      `, [id, user, name, template, namespace, 'ct-' + id.replaceAll('-', ''), placement.storageClass,
        JSON.stringify(plan), JSON.stringify(userSpec(spec, driver?.lockedSpec ?? [])),
        config === null ? null : JSON.stringify(config)])
      await driver?.onCreate?.(conn, id, config, user)
      await conn.query('INSERT INTO container_file_operations (container_id) VALUES (?)', [id])
      for (const selection of selections) {
        await optIn(conn, id, selection.slot, selection, () => databaseImage(catalog, selection), databaseStorage)
      }
      return enqueue(conn, user, id, 'create')
    }))
    return c.json({ operationId }, 202)
  })

  app.get('/containers/:id/settings', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'manage')
    return c.json(settingsView(container))
  })

  app.patch('/containers/:id/settings', async (c) => {
    const input = await body(c)
    for (const field of Object.keys(input)) {
      if (field !== 'spec' && field !== 'templateConfig') throw invalid(`Unknown field: ${field.slice(0, 64)}`)
    }
    const updated = await transaction(db, async (conn) => {
      const container = await authorize(conn, c.get('user').id, c.req.param('id'), 'manage', true)
      await ensureIdle(conn, container, 'settings')
      const driver = driverFor(container.template)
      const current = containerSpec(container)
      const spec = mergeSpec(current, input.spec, specRules(catalog, driver))
      let config = templateConfig(container)
      if (input.templateConfig !== undefined) {
        if (!driver) throw invalid('templateConfig requires a managed template')
        config = driver.patch(config, input.templateConfig)
      }
      const resolved = spec.image === current.image ? container.resolved_image : null
      const stored = userSpec(spec, driver?.lockedSpec ?? [])
      await conn.query('UPDATE containers SET spec = ?, template_config = ?, resolved_image = ? WHERE id = ?',
        [JSON.stringify(stored), config === null ? null : JSON.stringify(config), resolved, container.id])
      return { ...container, spec: stored, template_config: config, resolved_image: resolved }
    })
    return c.json(settingsView(updated))
  })

  for (const kind of ['start', 'stop', 'restart', 'delete'] as const) {
    app.on(kind === 'delete' ? 'DELETE' : 'POST', kind === 'delete' ? '/containers/:id' : '/containers/:id/' + kind, async (c) => {
      const operationId = await transaction(db, async (conn) => {
        const user = c.get('user').id
        const container = await authorize(conn, user, c.req.param('id') ?? '', 'manage', true)
        await ensureIdle(conn, container, kind)
        if (kind === 'restart' && (container.desired_state !== 'running' || container.observed_state !== 'running')) {
          throw new ApiError(409, 'container_state_conflict', 'Container is not running')
        }
        const desired = { start: 'running', stop: 'stopped', restart: 'running', delete: 'deleting' }[kind]
        const observed = { start: 'starting', stop: 'stopping', restart: 'stopping', delete: 'deleting' }[kind]
        await conn.query('UPDATE containers SET desired_state = ?, observed_state = ? WHERE id = ?', [desired, observed, container.id])
        return enqueue(conn, user, container.id, kind)
      })
      return c.json({ operationId }, 202)
    })
  }

  app.get('/operations/:id', async (c) => {
    const { rows: [operation] } = await db.query<Operation>(
      'SELECT * FROM operations WHERE id = ?', [checkId(c.req.param('id'))],
    )
    if (!operation) throw new ApiError(404, 'not_found', 'Operation not found')
    await authorize(db, c.get('user').id, operation.container_id, 'manage', false, true)
    return c.json({
      id: operation.id, containerId: operation.container_id, kind: operation.kind, slot: operation.slot,
      state: operation.state, createdAt: operation.created_at, startedAt: operation.started_at,
      finishedAt: operation.finished_at, failureReason: operation.failure_reason,
    })
  })

  app.get('/containers/:id/databases', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'read')
    return c.json(publicSlots(await slots(db, container.id)))
  })

  app.post('/containers/:id/databases/:slot', async (c) => {
    const id = checkId(c.req.param('id'))
    const slot = parseSlot(c.req.param('slot'))
    const user = c.get('user').id
    const data = databaseInput(slot, slot === 'redis' && !c.req.raw.body ? {} : await body(c))
    const operationId = await transaction(db, async (conn) => {
      const container = await authorize(conn, user, id, 'manage', true, true)
      return idempotent(conn, user, `database:${id}:${slot}`, key(c),
        JSON.stringify(data), async () => {
          if (container.deleted_at) throw new ApiError(404, 'not_found', 'Container not found')
          requireCapability(container, 'databases')
          await ensureIdle(conn, container, 'database')
          // Retrying a failed slot reuses its row; only a new slot counts against the owner's quota.
          if (!(await slots(conn, id)).some((entry) => entry.slot === slot)) {
            await checkQuota(conn, container.owner_id, quotas, 0, 1)
          }
          await optIn(conn, id, slot, data, () => databaseImage(catalog, data), databaseStorage)
          return enqueue(conn, user, id, 'database', slot)
        })
    })
    return c.json({ operationId }, 202)
  })

  return app
}
