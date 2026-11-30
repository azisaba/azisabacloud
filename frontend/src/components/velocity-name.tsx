import { useEffect, useRef, useState } from 'react'
import { Check, Clipboard } from 'lucide-react'
import { Button } from '#/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '#/components/ui/tooltip'

export function VelocityName({ name }: { name: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const reset = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(reset.current), [])

  async function copy() {
    window.clearTimeout(reset.current)
    try {
      await navigator.clipboard.writeText(name)
      setStatus('copied')
      reset.current = window.setTimeout(() => setStatus('idle'), 2_000)
    } catch {
      setStatus('failed')
    }
  }

  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1 align-middle">
      <code className="min-w-0 wrap-anywhere">{name}</code>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Velocity 登録名をコピー"
              onClick={() => void copy()}
            />
          }
        >
          {status === 'copied' ? (
            <Check aria-hidden="true" />
          ) : (
            <Clipboard aria-hidden="true" />
          )}
        </TooltipTrigger>
        <TooltipContent>
          {status === 'copied' ? 'コピーしました' : 'Velocity 登録名をコピー'}
        </TooltipContent>
      </Tooltip>
      <span
        role="status"
        className={status === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
      >
        {status === 'copied'
          ? 'Velocity 登録名をコピーしました。'
          : status === 'failed'
            ? 'コピーできませんでした。'
            : ''}
      </span>
    </span>
  )
}
