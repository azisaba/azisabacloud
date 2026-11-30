import type {
  Catalog,
  DatabaseEngine,
  DatabaseSelection,
  DatabaseSlot,
} from '#/lib/api'
import { Input } from '#/components/ui/input'

export const selectClass =
  'h-9 w-full rounded-md border bg-background px-3 text-sm focus-visible:outline-ring'

export const engineNames: Record<DatabaseEngine, string> = {
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  redis: 'Redis',
}

export function databaseInput(
  selection: DatabaseSelection,
  catalog: Catalog,
): DatabaseSelection | null {
  const image = selection.image?.trim()
  if (!image) return { engine: selection.engine }
  const rule = catalog.databases[selection.engine]
  const valid =
    image.length <= 512 &&
    rule.allowedRepositories.some(
      (repository) =>
        image.startsWith(repository) &&
        /^(?::[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})$/.test(
          image.slice(repository.length),
        ),
    )
  return valid ? { engine: selection.engine, image } : null
}

export function DatabaseFields({
  slot,
  selection,
  catalog,
  onChange,
}: {
  slot: DatabaseSlot
  selection: DatabaseSelection
  catalog: Catalog
  onChange: (selection: DatabaseSelection) => void
}) {
  const { defaultImage, allowedRepositories } =
    catalog.databases[selection.engine]
  return (
    <div className="space-y-3">
      {slot === 'sql' && (
        <label className="block space-y-1 text-sm">
          <span>SQL 製品</span>
          <select
            className={selectClass}
            value={selection.engine}
            onChange={(event) => {
              onChange({
                engine: event.target.value === 'mariadb' ? 'mariadb' : 'mysql',
              })
            }}
          >
            <option value="mysql">MySQL</option>
            <option value="mariadb">MariaDB</option>
          </select>
        </label>
      )}
      <label className="block space-y-1 text-sm">
        <span>{slot === 'sql' ? 'SQL' : 'Redis'} イメージ（任意）</span>
        <Input
          value={selection.image ?? ''}
          maxLength={512}
          placeholder={defaultImage}
          onChange={(event) =>
            onChange({ ...selection, image: event.target.value })
          }
        />
        <span className="block break-all text-muted-foreground">
          既定値 {defaultImage}。指定する場合はタグまたは digest が必要です。
        </span>
        <span className="block break-all text-muted-foreground">
          許可リポジトリ {allowedRepositories.join('、')}
        </span>
      </label>
    </div>
  )
}
