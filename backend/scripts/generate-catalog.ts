import { writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import type { Catalog } from '../src/catalog.ts'
import { validateCatalog } from '../src/config.ts'

// mcVersion:imageTag[:paperBuild]
const defaultMinecraft = [
  '26.3:java25-jdk',
  '26.2:java25-jdk',
  '26.1.2:java25-jdk',
  '1.21.11:java21-jdk',
  '1.20.6:java21-jdk',
  '1.19.4:java17-jdk',
  '1.18.2:java17-jdk',
  '1.17.1:java17-jdk',
  '1.16.5:java11-jdk',
  '1.15.2:java11-jdk',
  '1.14.4:java11-jdk',
  '1.13.2:java11-jdk',
  '1.12.2:java11-jdk',
]

// planId:cpu:memory:storage
const defaultPlans = [
  'micro:1:2Gi:10Gi',
  'small:2:2Gi:10Gi',
  'standard-2:2:4Gi:10Gi',
  'standard-4:4:8Gi:10Gi',
  'standard-8:8:16Gi:10Gi',
  'highmem-2:2:8Gi:10Gi',
  'highmem-4:4:16Gi:10Gi',
  'highcpu-2:2:2Gi:10Gi',
  'highcpu-4:4:4Gi:10Gi',
  'highcpu-8:8:8Gi:10Gi',
]

async function latestStableBuild(version: string): Promise<number> {
  const response = await fetch(
    `https://fill.papermc.io/v3/projects/paper/versions/${encodeURIComponent(version)}/builds`,
    {
      headers: { 'User-Agent': 'AzisabaCloud/0.1 (https://azisaba.net)' },
      signal: AbortSignal.timeout(15_000),
    },
  )
  if (!response.ok) throw new Error(`Paper ${version}: HTTP ${response.status}`)
  const builds: unknown = await response.json()
  if (!Array.isArray(builds)) throw new Error(`Paper ${version}: unexpected build list`)
  let latest = 0
  for (const build of builds) {
    if (build?.channel === 'STABLE' && Number.isSafeInteger(build.id) && build.downloads?.['server:default']?.url) {
      latest = Math.max(latest, build.id)
    }
  }
  if (!latest) throw new Error(`Paper ${version}: no downloadable stable build. Specify a verified build explicitly if available.`)
  return latest
}

function minecraftEntry(value: string) {
  const [version, imageTag, build, ...extra] = value.split(':')
  if (!version || !imageTag || extra.length || (build !== undefined && !/^\d+$/.test(build))) {
    throw new Error(`Expected VERSION:IMAGE_TAG[:PAPER_BUILD], got ${value}`)
  }
  return { version, imageTag, paperBuild: build === undefined ? undefined : Number(build) }
}

function planEntry(value: string) {
  const [id, cpu, memory, storage, ...extra] = value.split(':')
  if (!id || !cpu || !memory || !storage || extra.length) {
    throw new Error(`Expected ID:CPU:MEMORY:STORAGE, got ${value}`)
  }
  return { id, cpu, memory, storage }
}

async function main() {
  const { values } = parseArgs({
    options: {
      minecraft: { type: 'string', multiple: true },
      plan: { type: 'string', multiple: true },
      output: { type: 'string', default: 'catalog.json' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(`Usage: pnpm generate-catalog [options]
  --minecraft VERSION:IMAGE_TAG[:PAPER_BUILD]  Repeatable, defaults to 1.21.11:java21
  --plan ID:CPU:MEMORY:STORAGE                  Repeatable, defaults to standard:2:2Gi:2Gi
  --output PATH                                Defaults to catalog.json, use - for stdout
  --help`)
    return
  }

  const entries = (values.minecraft ?? defaultMinecraft).map(minecraftEntry)
  const engines = ['mysql', 'mariadb', 'redis'] as const
  const catalog: Catalog = {
    minecraft: {
      versions: entries.map(({ paperBuild, ...entry }) => ({
        ...entry,
        paperBuild: paperBuild ?? (entry.version === '1.13.2' ? 377 : 1),
      })),
    },
    presets: [],
    images: { allowedRepositories: [] },
    plans: (values.plan ?? defaultPlans).map(planEntry),
    databases: Object.fromEntries(engines.map(engine =>
      [engine, { defaultImage: `${engine}:latest`, allowedRepositories: [engine] }],
    )) as Catalog['databases'],
  }
  validateCatalog(catalog)

  for (const [index, entry] of entries.entries()) {
    if (entry.paperBuild === undefined) {
      catalog.minecraft.versions[index].paperBuild = await latestStableBuild(entry.version)
    }
  }

  const output = JSON.stringify(validateCatalog(catalog), null, 2) + '\n'
  if (values.output === '-') process.stdout.write(output)
  else await writeFile(values.output, output, { flag: 'wx' })
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
