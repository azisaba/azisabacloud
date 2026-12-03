import type { ContainerSpec, SpecField } from '#/lib/api'
import { Input } from '#/components/ui/input'

export type SpecDraft = {
  image: string
  command: string
  args: string
  env: string
  mountPath: string
  runAsUser: string
  runAsGroup: string
}

export const textareaClass =
  'min-h-20 w-full rounded-md border bg-background px-3 py-2 font-mono text-sm focus-visible:outline-ring'

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/
const maxEntries = 100
const maxValueBytes = 32 * 1024

export function envNameError(name: string) {
  if (!envName.test(name))
    return `環境変数名「${name}」は英字・数字・_ で、数字以外から始めてください。`
  if (name.startsWith('AZCLOUD_'))
    return `環境変数名「${name}」は予約されています（AZCLOUD_ で始まる名前は使えません）。`
  return ''
}

export function toDraft(spec: Partial<ContainerSpec>): SpecDraft {
  return {
    image: spec.image ?? '',
    command: (spec.command ?? []).join('\n'),
    args: (spec.args ?? []).join('\n'),
    env: Object.entries(spec.env ?? {})
      .map(([name, value]) => `${name}=${value}`)
      .join('\n'),
    mountPath: spec.mountPath ?? '/data',
    runAsUser: String(spec.runAsUser ?? 1000),
    runAsGroup: String(spec.runAsGroup ?? 1000),
  }
}

function lines(text: string) {
  const items = text.replace(/\r\n?/g, '\n').split('\n')
  while (items.length && items[items.length - 1] === '') items.pop()
  return items
}

function imageAllowed(image: string, repositories: Array<string>) {
  return (
    image.length <= 512 &&
    repositories.some(
      (repository) =>
        image.startsWith(repository) &&
        /^(?::[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})$/.test(
          image.slice(repository.length),
        ),
    )
  )
}

function mountPathError(path: string) {
  if (!path.startsWith('/') || path.length > 1024)
    return 'マウント先は / で始まる絶対パスで指定してください。'
  const parts = path.split('/').slice(1)
  if (parts.some((part) => !part || part === '.' || part === '..'))
    return 'マウント先に空の要素、. 、.. は使えません。'
  if (['proc', 'sys', 'dev'].includes(parts[0]))
    return 'マウント先に /proc、/sys、/dev とその配下は使えません。'
  return ''
}

function id(text: string, label: string) {
  const value = Number(text)
  if (!/^\d+$/.test(text.trim()) || value < 1 || value > 65535)
    throw new Error(`${label}は 1〜65535 の整数で指定してください。`)
  return value
}

/** Converts the draft into the spec fields that are not locked by the template. */
export function fromDraft(
  draft: SpecDraft,
  locked: ReadonlyArray<SpecField>,
  allowedRepositories: ReadonlyArray<string>,
): Partial<ContainerSpec> {
  const spec: Partial<ContainerSpec> = {}
  const open = (field: SpecField) => !locked.includes(field)
  if (open('image')) {
    const image = draft.image.trim()
    if (!imageAllowed(image, [...allowedRepositories]))
      throw new Error(
        'イメージは許可リポジトリのタグ（:tag）または digest（@sha256:…）で指定してください。',
      )
    spec.image = image
  }
  for (const field of ['command', 'args'] as const) {
    if (!open(field)) continue
    const items = lines(draft[field])
    if (items.length > 64 || items.some((item) => item.length > 4096))
      throw new Error(
        `${field} は64要素以下、各要素4,096文字以下で指定してください。`,
      )
    spec[field] = items
  }
  if (open('env')) {
    const env: Record<string, string> = {}
    for (const line of lines(draft.env)) {
      if (!line.trim()) continue
      const separator = line.indexOf('=')
      if (separator < 1)
        throw new Error(
          `環境変数「${line}」は KEY=VALUE の形式で指定してください。`,
        )
      const name = line.slice(0, separator).trim()
      const value = line.slice(separator + 1)
      const error = envNameError(name)
      if (error) throw new Error(error)
      if (name in env) throw new Error(`環境変数「${name}」が重複しています。`)
      if (new TextEncoder().encode(value).length > maxValueBytes)
        throw new Error(`環境変数「${name}」の値は32KiB以下にしてください。`)
      env[name] = value
    }
    if (Object.keys(env).length > maxEntries)
      throw new Error('環境変数は100個以下にしてください。')
    spec.env = env
  }
  if (open('mountPath')) {
    const path = draft.mountPath.trim()
    const error = mountPathError(path)
    if (error) throw new Error(error)
    spec.mountPath = path
  }
  if (open('runAsUser')) spec.runAsUser = id(draft.runAsUser, '実行 UID')
  if (open('runAsGroup')) spec.runAsGroup = id(draft.runAsGroup, '実行 GID')
  return spec
}

export function SpecFields({
  draft,
  locked,
  allowedRepositories,
  onChange,
}: {
  draft: SpecDraft
  locked: ReadonlyArray<SpecField>
  allowedRepositories: ReadonlyArray<string>
  onChange: (draft: SpecDraft) => void
}) {
  const open = (field: SpecField) => !locked.includes(field)
  const set = (field: keyof SpecDraft, value: string) =>
    onChange({ ...draft, [field]: value })
  return (
    <div className="space-y-4">
      {open('image') && (
        <label className="block space-y-1 text-sm">
          <span>イメージ</span>
          <Input
            required
            maxLength={512}
            value={draft.image}
            placeholder="ghcr.io/example/app:1.0.0"
            onChange={(event) => set('image', event.target.value)}
          />
          <span className="block break-all text-muted-foreground">
            タグまたは digest が必要です。起動前に digest
            に固定されます。許可リポジトリ{' '}
            {allowedRepositories.length
              ? allowedRepositories.join('、')
              : '（なし）'}
          </span>
        </label>
      )}
      {open('command') && (
        <label className="block space-y-1 text-sm">
          <span>command（任意、1行に1要素）</span>
          <textarea
            className={textareaClass}
            value={draft.command}
            spellCheck={false}
            onChange={(event) => set('command', event.target.value)}
          />
          <span className="block text-muted-foreground">
            イメージの ENTRYPOINT を置き換えます。空欄ならイメージの既定値です。
          </span>
        </label>
      )}
      {open('args') && (
        <label className="block space-y-1 text-sm">
          <span>args（任意、1行に1要素）</span>
          <textarea
            className={textareaClass}
            value={draft.args}
            spellCheck={false}
            onChange={(event) => set('args', event.target.value)}
          />
          <span className="block text-muted-foreground">
            イメージの CMD を置き換えます。空欄ならイメージの既定値です。
          </span>
        </label>
      )}
      {open('mountPath') && (
        <label className="block space-y-1 text-sm">
          <span>永続ボリュームのマウント先</span>
          <Input
            required
            maxLength={1024}
            value={draft.mountPath}
            onChange={(event) => set('mountPath', event.target.value)}
          />
        </label>
      )}
      {(open('runAsUser') || open('runAsGroup')) && (
        <div className="grid gap-4 sm:grid-cols-2">
          {open('runAsUser') && (
            <label className="block space-y-1 text-sm">
              <span>実行 UID</span>
              <Input
                required
                inputMode="numeric"
                value={draft.runAsUser}
                onChange={(event) => set('runAsUser', event.target.value)}
              />
            </label>
          )}
          {open('runAsGroup') && (
            <label className="block space-y-1 text-sm">
              <span>実行 GID</span>
              <Input
                required
                inputMode="numeric"
                value={draft.runAsGroup}
                onChange={(event) => set('runAsGroup', event.target.value)}
              />
            </label>
          )}
        </div>
      )}
      {open('env') && (
        <label className="block space-y-1 text-sm">
          <span>環境変数（任意、1行に KEY=VALUE）</span>
          <textarea
            className={textareaClass}
            value={draft.env}
            spellCheck={false}
            onChange={(event) => set('env', event.target.value)}
          />
          <span className="block text-muted-foreground">
            トークンなどの秘密値はここではなく「秘密 env」に設定してください。
            AZCLOUD_ で始まる名前は予約されています。
          </span>
        </label>
      )}
    </div>
  )
}
