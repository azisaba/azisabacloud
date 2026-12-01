import { useState } from 'react'
import type { FormEvent } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { api, errorMessage } from '#/lib/api'
import type { Catalog, DatabaseSelection, DatabaseSlot } from '#/lib/api'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'
import {
  DatabaseFields,
  databaseInput,
  selectClass,
} from '#/components/database-fields'
import { useOperations } from '#/components/operations'
import { useIdempotentPost } from '#/hooks/use-idempotent-post'

export const Route = createFileRoute('/_authenticated/servers/new')({
  loader: ({ abortController }) =>
    api<Catalog>('/catalog', { signal: abortController.signal }),
  component: NewServer,
})

function NewServer() {
  const catalog = Route.useLoaderData()
  const { track } = useOperations()
  const navigate = useNavigate()
  const post = useIdempotentPost()
  const [name, setName] = useState('')
  const [serverId, setServerId] = useState('')
  const [version, setVersion] = useState('')
  const [planId, setPlanId] = useState('')
  const [jvmOpts, setJvmOpts] = useState('')
  const [customServerJar, setCustomServerJar] = useState('')
  const [databases, setDatabases] = useState<
    Partial<Record<DatabaseSlot, DatabaseSelection>>
  >({})
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const empty = !catalog.minecraftVersions.length || !catalog.plans.length

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (saving || empty) return
    setFailure('')
    const trimmed = name.trim()
    if (
      !trimmed ||
      trimmed.length > 100 ||
      Array.from(trimmed).some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      )
    ) {
      setFailure(
        '表示名は制御文字を含まない100文字以下の名前を入力してください。',
      )
      return
    }
    const selected: Partial<Record<DatabaseSlot, DatabaseSelection>> = {}
    for (const slot of ['sql', 'redis'] as const) {
      const config = databases[slot]
      if (!config) continue
      const input = databaseInput(config, catalog)
      if (!input) {
        setFailure(`${slot.toUpperCase()} のイメージ指定を確認してください。`)
        return
      }
      selected[slot] = input
    }
    setSaving(true)
    try {
      const { operationId } = await post('/servers', {
        name: trimmed,
        serverId,
        minecraftVersion: version,
        planId,
        ...(customServerJar.trim()
          ? { customServerJar: customServerJar.trim() }
          : {}),
        ...(jvmOpts.trim() ? { jvmOpts: jvmOpts.trim() } : {}),
        ...(Object.keys(selected).length ? { databases: selected } : {}),
      })
      track({ id: operationId, kind: 'create', name: trimmed })
      await navigate({ to: '/servers' })
    } catch (error) {
      setFailure(errorMessage(error))
      setSaving(false)
    }
  }

  return (
    <section className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold">サーバーを作成</h1>
      <form
        onSubmit={(event) => void submit(event)}
        className="space-y-4 rounded-lg border p-4 sm:p-6"
      >
        <fieldset disabled={saving} className="space-y-4">
          <label className="block space-y-1 text-sm">
            <span>表示名</span>
            <Input
              required
              maxLength={100}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span>サーバーID</span>
            <Input
              required
              maxLength={16}
              pattern={'[a-zA-Z0-9_\\-]{1,16}'}
              value={serverId}
              onChange={(event) => setServerId(event.target.value)}
            />
            <span className="text-muted-foreground">
              半角英数字、ハイフン、アンダースコアで1〜16文字
            </span>
          </label>
          <label className="block space-y-1 text-sm">
            <span>Minecraft バージョン</span>
            <select
              required
              className={selectClass}
              value={version}
              onChange={(event) => setVersion(event.target.value)}
            >
              <option value="">選択してください</option>
              {catalog.minecraftVersions.map((item) => (
                <option key={item.version}>{item.version}</option>
              ))}
            </select>
          </label>
          <label className="block space-y-1 text-sm">
            <span>プラン</span>
            <select
              required
              className={selectClass}
              value={planId}
              onChange={(event) => setPlanId(event.target.value)}
            >
              <option value="">選択してください</option>
              {catalog.plans.map((plan) => (
                <option key={plan.id} value={plan.id}>
                  {plan.id} · CPU {plan.cpu} · メモリ {plan.memory} · 容量{' '}
                  {plan.storage}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1 text-sm">
            <span>カスタムサーバー JAR の絶対パス（任意）</span>
            <Input
              maxLength={1024}
              placeholder="/data/server.jar"
              value={customServerJar}
              onChange={(event) => setCustomServerJar(event.target.value)}
            />
            <span className="block text-muted-foreground">
              /data/ から始まる絶対パスを指定してください。
              初回起動前に指定のパスへ JAR
              をアップロードしてください。空欄の場合は Paper を使用します。
            </span>
          </label>
          <label className="block space-y-1 text-sm">
            <span>JVM_OPTS（任意）</span>
            <Input
              maxLength={4096}
              value={jvmOpts}
              onChange={(event) => setJvmOpts(event.target.value)}
              placeholder="-XX:+UseG1GC"
            />
            <span className="block text-muted-foreground">
              作成するサーバーの JVM
              引数を1行で指定します。空欄の場合は既定の設定を使います。
            </span>
          </label>
          {(['sql', 'redis'] as const).map((slot) => {
            const selection = databases[slot]
            return (
              <section key={slot} className="space-y-3 rounded-md border p-3">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={Boolean(selection)}
                    onChange={(event) => {
                      const enabled = event.target.checked
                      setDatabases((current) => ({
                        ...current,
                        [slot]: enabled
                          ? { engine: slot === 'sql' ? 'mysql' : 'redis' }
                          : undefined,
                      }))
                    }}
                  />
                  {slot === 'sql' ? '専用 SQL を有効化' : '専用 Redis を有効化'}
                </label>
                {selection && (
                  <DatabaseFields
                    slot={slot}
                    selection={selection}
                    catalog={catalog}
                    onChange={(value) =>
                      setDatabases((current) => ({ ...current, [slot]: value }))
                    }
                  />
                )}
              </section>
            )
          })}
          {empty && (
            <p role="status">
              現在選択できる Minecraft バージョンまたはプランがありません。
            </p>
          )}
          {failure && (
            <p className="text-sm text-destructive" role="alert">
              {failure}
            </p>
          )}
          <Button type="submit" disabled={saving || empty}>
            {saving ? '送信中…' : '作成'}
          </Button>
        </fieldset>
      </form>
    </section>
  )
}
