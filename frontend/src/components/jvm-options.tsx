import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, api, errorMessage } from '#/lib/api'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'

export function JvmOptions({
  serverId,
  disabled,
}: {
  serverId: string
  disabled: boolean
}) {
  const path = `/servers/${serverId}/jvm-opts`
  const [saved, setSaved] = useState<string>()
  const [value, setValue] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [forbidden, setForbidden] = useState(false)
  const [failure, setFailure] = useState('')
  const [message, setMessage] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void api<{ jvmOpts: string }>(path, { signal: controller.signal }).then(
      ({ jvmOpts }) => {
        if (controller.signal.aborted) return
        setSaved(jvmOpts)
        setValue(jvmOpts)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && error.status === 403)
          setForbidden(true)
        else setFailure(errorMessage(error))
      },
    )
    return () => controller.abort()
  }, [path, attempt])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (disabled || saving || saved === undefined || value.trim() === saved)
      return
    setSaving(true)
    setFailure('')
    setMessage('')
    try {
      const { jvmOpts } = await api<{ jvmOpts: string }>(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jvmOpts: value }),
      })
      setSaved(jvmOpts)
      setValue(jvmOpts)
      setMessage('保存しました。次回起動時に反映されます。')
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  if (forbidden) return null
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h2 className="font-semibold">JVM 引数</h2>
      {saved !== undefined ? (
        <form className="space-y-3" onSubmit={(event) => void save(event)}>
          <label className="block space-y-1 text-sm">
            <span>JVM_OPTS</span>
            <Input
              value={value}
              maxLength={4096}
              disabled={disabled || saving}
              onChange={(event) => {
                setValue(event.target.value)
                setMessage('')
              }}
            />
            <span className="block text-muted-foreground">
              次回起動時に反映します。空欄で既定値に戻します。
            </span>
          </label>
          <Button
            type="submit"
            disabled={disabled || saving || saved === value.trim()}
          >
            {saving ? '保存中…' : '保存'}
          </Button>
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
