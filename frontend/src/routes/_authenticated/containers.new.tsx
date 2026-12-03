import { useState } from 'react'
import type { FormEvent } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { api, errorMessage } from '#/lib/api'
import type {
  Catalog,
  ContainerSpec,
  DatabaseSelection,
  DatabaseSlot,
  SpecField,
  Template,
} from '#/lib/api'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'
import {
  DatabaseFields,
  databaseInput,
  selectClass,
} from '#/components/database-fields'
import { SpecFields, fromDraft, toDraft } from '#/components/container-spec'
import type { SpecDraft } from '#/components/container-spec'
import {
  MinecraftFields,
  emptyMinecraftDraft,
  minecraftError,
} from '#/components/templates/minecraft'
import type { MinecraftDraft } from '#/components/templates/minecraft'
import { useOperations } from '#/components/operations'
import { useIdempotentPost } from '#/hooks/use-idempotent-post'

export const Route = createFileRoute('/_authenticated/containers/new')({
  loader: ({ abortController }) =>
    api<Catalog>('/catalog', { signal: abortController.signal }),
  component: NewContainer,
})

const custom = ''

function initialDraft(template: Template | undefined): SpecDraft {
  return toDraft(template?.kind === 'preset' ? template.spec : {})
}

function NewContainer() {
  const catalog = Route.useLoaderData()
  const { track } = useOperations()
  const navigate = useNavigate()
  const post = useIdempotentPost()
  const [name, setName] = useState('')
  const [templateId, setTemplateId] = useState(custom)
  const [planId, setPlanId] = useState('')
  const [draft, setDraft] = useState<SpecDraft>(() => initialDraft(undefined))
  const [minecraft, setMinecraft] =
    useState<MinecraftDraft>(emptyMinecraftDraft)
  const [databases, setDatabases] = useState<
    Partial<Record<DatabaseSlot, DatabaseSelection>>
  >({})
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const template = catalog.templates.find((item) => item.id === templateId)
  const locked: Array<SpecField> =
    template?.kind === 'managed' ? template.lockedSpec : []
  const empty = !catalog.plans.length

  function chooseTemplate(id: string) {
    setTemplateId(id)
    setDraft(initialDraft(catalog.templates.find((item) => item.id === id)))
    setMinecraft(emptyMinecraftDraft)
    setFailure('')
  }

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
    let spec: Partial<ContainerSpec>
    try {
      spec = fromDraft(draft, locked, catalog.images.allowedRepositories)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
      return
    }
    if (template?.id === 'minecraft') {
      const error = minecraftError(minecraft)
      if (error) {
        setFailure(error)
        return
      }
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
      const { operationId } = await post('/containers', {
        name: trimmed,
        planId,
        ...(template ? { template: template.id } : {}),
        ...(Object.keys(spec).length ? { spec } : {}),
        ...(template?.id === 'minecraft'
          ? {
              templateConfig: {
                version: minecraft.version,
                serverId: minecraft.serverId,
                ...(minecraft.jvmOpts.trim()
                  ? { jvmOpts: minecraft.jvmOpts.trim() }
                  : {}),
                ...(minecraft.customServerJar.trim()
                  ? { customServerJar: minecraft.customServerJar.trim() }
                  : {}),
              },
            }
          : {}),
        ...(Object.keys(selected).length ? { databases: selected } : {}),
      })
      track({ id: operationId, kind: 'create', name: trimmed })
      await navigate({ to: '/containers' })
    } catch (error) {
      setFailure(errorMessage(error))
      setSaving(false)
    }
  }

  return (
    <section className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold">コンテナを作成</h1>
      <form
        onSubmit={(event) => void submit(event)}
        className="space-y-4 rounded-lg border p-4 sm:p-6"
      >
        <fieldset disabled={saving} className="space-y-4">
          <label className="block space-y-1 text-sm">
            <span>テンプレート</span>
            <select
              className={selectClass}
              value={templateId}
              onChange={(event) => chooseTemplate(event.target.value)}
            >
              <option value={custom}>カスタム（イメージを指定）</option>
              {catalog.templates.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
            <span className="block text-muted-foreground">
              {template
                ? template.description
                : '許可リポジトリのイメージを自由に指定してコンテナを作ります。'}
            </span>
          </label>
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
          {template?.kind === 'managed' && (
            <MinecraftFields
              draft={minecraft}
              versions={template.minecraft.versions}
              onChange={setMinecraft}
            />
          )}
          <SpecFields
            draft={draft}
            locked={locked}
            allowedRepositories={catalog.images.allowedRepositories}
            onChange={setDraft}
          />
          {template?.kind === 'preset' &&
            template.secretEnvNames.length > 0 && (
              <p className="rounded-md bg-muted p-3 text-sm">
                作成後、起動する前に「設定」タブで秘密 env{' '}
                {template.secretEnvNames.map((secret, index) => (
                  <span key={secret}>
                    {index > 0 && '、'}
                    <code>{secret}</code>
                  </span>
                ))}{' '}
                を設定してください。
              </p>
            )}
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
          {empty && <p role="status">現在選択できるプランがありません。</p>}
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
