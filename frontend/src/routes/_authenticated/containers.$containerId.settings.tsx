import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { createFileRoute, getRouteApi, useRouter } from '@tanstack/react-router'
import { ApiError, api, errorMessage } from '#/lib/api'
import type {
  Catalog,
  ContainerSettings,
  ContainerSpec,
  Secrets,
} from '#/lib/api'
import { useContainerActions } from '#/components/container-actions'
import {
  SpecFields,
  envNameError,
  fromDraft,
  toDraft,
} from '#/components/container-spec'
import type { SpecDraft } from '#/components/container-spec'
import {
  MinecraftFields,
  minecraftError,
} from '#/components/templates/minecraft'
import type { MinecraftDraft } from '#/components/templates/minecraft'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'

export const Route = createFileRoute(
  '/_authenticated/containers/$containerId/settings',
)({
  loader: ({ abortController }) =>
    api<Catalog>('/catalog', { signal: abortController.signal }),
  component: SettingsPage,
})

const detail = getRouteApi('/_authenticated/containers/$containerId')

function SettingsPage() {
  const container = detail.useLoaderData()
  return (
    <div className="max-w-2xl space-y-5" key={container.id}>
      <p className="rounded-md bg-muted p-3 text-sm">
        設定の変更は保存しても稼働中のコンテナには反映されません。次回の起動時（再起動を含む）に反映されます。
      </p>
      <SpecSettings />
      {container.capabilities.includes('secrets') && <SecretSettings />}
    </div>
  )
}

function useForbidden() {
  const [forbidden, setForbidden] = useState(false)
  return [forbidden, setForbidden] as const
}

function SpecSettings() {
  const catalog = Route.useLoaderData()
  const { container, locked: busy } = useContainerActions()
  const path = `/containers/${container.id}/settings`
  const [settings, setSettings] = useState<ContainerSettings>()
  const [draft, setDraft] = useState<SpecDraft>()
  const [minecraft, setMinecraft] = useState<MinecraftDraft>()
  const [attempt, setAttempt] = useState(0)
  const [forbidden, setForbidden] = useForbidden()
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const [message, setMessage] = useState('')

  function apply(result: ContainerSettings) {
    setSettings(result)
    setDraft(toDraft(result.spec))
    setMinecraft(result.templateConfig ?? undefined)
  }

  useEffect(() => {
    const controller = new AbortController()
    void api<ContainerSettings>(path, { signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted) apply(result)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && error.status === 403)
          setForbidden(true)
        else setFailure(errorMessage(error))
      },
    )
    return () => controller.abort()
  }, [path, attempt, setForbidden])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy || saving || !settings || !draft) return
    setFailure('')
    setMessage('')
    let spec: Partial<ContainerSpec>
    try {
      spec = fromDraft(
        draft,
        settings.lockedSpec,
        catalog.images.allowedRepositories,
      )
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
      return
    }
    if (minecraft) {
      const error = minecraftError(minecraft)
      if (error) {
        setFailure(error)
        return
      }
    }
    setSaving(true)
    try {
      const result = await api<ContainerSettings>(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          spec,
          ...(minecraft
            ? {
                templateConfig: {
                  jvmOpts: minecraft.jvmOpts.trim(),
                  customServerJar: minecraft.customServerJar.trim(),
                },
              }
            : {}),
        }),
      })
      apply(result)
      setMessage('保存しました。次回起動時に反映されます。')
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  if (forbidden)
    return (
      <p className="text-sm text-muted-foreground">
        設定の閲覧・変更には管理権限が必要です。
      </p>
    )
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h2 className="font-semibold">コンテナ設定</h2>
      {settings && draft ? (
        <form className="space-y-4" onSubmit={(event) => void save(event)}>
          <fieldset disabled={busy || saving} className="space-y-4">
            {minecraft && (
              <MinecraftFields draft={minecraft} onChange={setMinecraft} />
            )}
            <SpecFields
              draft={draft}
              locked={settings.lockedSpec}
              allowedRepositories={catalog.images.allowedRepositories}
              onChange={(value) => {
                setDraft(value)
                setMessage('')
              }}
            />
            <Button type="submit">{saving ? '保存中…' : '保存'}</Button>
          </fieldset>
          {busy && (
            <p className="text-sm text-muted-foreground">
              操作の実行中は保存できません。
            </p>
          )}
        </form>
      ) : failure ? (
        <Button
          variant="outline"
          onClick={() => {
            setFailure('')
            setAttempt((count) => count + 1)
          }}
        >
          再試行
        </Button>
      ) : (
        <p role="status" className="text-sm">
          読み込み中…
        </p>
      )}
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </section>
  )
}

function SecretSettings() {
  const { container } = useContainerActions()
  const router = useRouter()
  const base = `/containers/${container.id}/secrets`
  const [secrets, setSecrets] = useState<Secrets>()
  const [attempt, setAttempt] = useState(0)
  const [forbidden, setForbidden] = useForbidden()
  const [failure, setFailure] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [newName, setNewName] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const deleting = container.desiredState === 'deleting'

  useEffect(() => {
    const controller = new AbortController()
    void api<Secrets>(base, { signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted) setSecrets(result)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && error.status === 403)
          setForbidden(true)
        else setFailure(errorMessage(error))
      },
    )
    return () => controller.abort()
  }, [base, attempt, setForbidden])

  async function change(name: string, value: string | null) {
    if (busy || deleting) return
    setFailure('')
    setMessage('')
    const error = envNameError(name)
    if (error) {
      setFailure(error)
      return
    }
    if (value !== null && new TextEncoder().encode(value).length > 32 * 1024) {
      setFailure('秘密 env の値は32KiB以下にしてください。')
      return
    }
    setBusy(true)
    try {
      await api<void>(`${base}/${encodeURIComponent(name)}`, {
        method: value === null ? 'DELETE' : 'PUT',
        ...(value === null
          ? {}
          : {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ value }),
            }),
      })
      setValues((current) => {
        const next = { ...current }
        delete next[name]
        return next
      })
      if (name === newName.trim()) setNewName('')
      setMessage(
        value === null
          ? `${name} を削除しました。次回起動時に反映されます。`
          : `${name} を保存しました。次回起動時に反映されます。`,
      )
      setAttempt((count) => count + 1)
      await router.invalidate()
    } catch (failed) {
      setFailure(
        failed instanceof ApiError && failed.status === 409
          ? 'コンテナの払い出しが完了してから設定してください。'
          : errorMessage(failed),
      )
    } finally {
      setBusy(false)
    }
  }

  if (forbidden) return null
  const rows = secrets
    ? [
        ...secrets.missing.map((name) => ({ name, missing: true })),
        ...secrets.names.map((name) => ({ name, missing: false })),
      ]
    : []

  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h2 className="font-semibold">秘密 env</h2>
      <p className="text-sm text-muted-foreground">
        トークンやパスワードを環境変数として渡します。保存した値は表示されません。上書きか削除だけができます。
      </p>
      {!secrets && !failure && (
        <p role="status" className="text-sm">
          読み込み中…
        </p>
      )}
      {secrets && (
        <fieldset disabled={busy || deleting} className="space-y-3">
          {rows.length === 0 && (
            <p className="text-sm text-muted-foreground">
              秘密 env はありません。
            </p>
          )}
          <ul className="divide-y rounded-md border">
            {rows.map(({ name, missing }) => (
              <li key={name} className="space-y-2 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="break-all">{name}</code>
                  {missing ? (
                    <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs text-destructive">
                      未設定
                    </span>
                  ) : (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-xs">
                      設定済み
                    </span>
                  )}
                </div>
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void change(name, values[name] ?? '')
                  }}
                >
                  <Input
                    type="password"
                    autoComplete="off"
                    aria-label={`${name} の値`}
                    placeholder={missing ? '値を入力' : '新しい値で上書き'}
                    className="min-w-0 flex-1"
                    value={values[name] ?? ''}
                    onChange={(event) =>
                      setValues((current) => ({
                        ...current,
                        [name]: event.target.value,
                      }))
                    }
                  />
                  <Button type="submit" disabled={!values[name]}>
                    保存
                  </Button>
                  {!missing && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        if (window.confirm(`${name} を削除しますか？`))
                          void change(name, null)
                      }}
                    >
                      削除
                    </Button>
                  )}
                </form>
              </li>
            ))}
          </ul>
          <form
            className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]"
            onSubmit={(event) => {
              event.preventDefault()
              void change(newName.trim(), values[newName.trim()] ?? '')
            }}
          >
            <Input
              aria-label="追加する秘密 env の名前"
              placeholder="NAME"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
            />
            <Input
              type="password"
              autoComplete="off"
              aria-label="追加する秘密 env の値"
              placeholder="値"
              value={values[newName.trim()] ?? ''}
              onChange={(event) =>
                setValues((current) => ({
                  ...current,
                  [newName.trim()]: event.target.value,
                }))
              }
            />
            <Button
              type="submit"
              disabled={!newName.trim() || !values[newName.trim()]}
            >
              追加
            </Button>
          </form>
        </fieldset>
      )}
      {failure && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
          {!secrets && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFailure('')
                setAttempt((count) => count + 1)
              }}
            >
              再試行
            </Button>
          )}
        </div>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </section>
  )
}
