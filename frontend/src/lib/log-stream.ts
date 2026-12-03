import { request } from './api'

export async function readLogs(
  containerId: string,
  signal: AbortSignal,
  onOpen: () => void,
  onLines: (lines: Array<string>) => void | Promise<void>,
) {
  const response = await request(`/containers/${containerId}/logs`, { signal })
  if (
    !response.body ||
    !response.headers.get('Content-Type')?.startsWith('text/event-stream')
  ) {
    throw new Error('Unexpected log response')
  }
  onOpen()
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let event = ''
  let data: Array<string> = []
  try {
    for (
      let chunk = await reader.read();
      !chunk.done;
      chunk = await reader.read()
    ) {
      buffer += chunk.value
      const lines: Array<string> = []
      for (
        let index = buffer.search(/[\r\n]/);
        index >= 0;
        index = buffer.search(/[\r\n]/)
      ) {
        if (buffer[index] === '\r' && index === buffer.length - 1) break
        const line = buffer.slice(0, index)
        buffer = buffer.slice(
          index + (buffer.slice(index, index + 2) === '\r\n' ? 2 : 1),
        )
        if (!line) {
          if (event === 'log' && data.length) lines.push(data.join('\n'))
          if (event === 'error') {
            await onLines(lines)
            return
          }
          event = ''
          data = []
          continue
        }
        if (line.startsWith(':')) continue
        const separator = line.indexOf(':')
        const field = separator < 0 ? line : line.slice(0, separator)
        const value =
          separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '')
        if (field === 'event') event = value
        if (field === 'data') data.push(value)
      }
      if (lines.length) await onLines(lines)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
