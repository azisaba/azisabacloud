import { useRef } from 'react'
import { ApiError, api, jsonBody } from '#/lib/api'

export function useIdempotentPost() {
  const retry = useRef<{ path: string; payload: string; key: string } | null>(
    null,
  )

  return async (path: string, body: unknown) => {
    const payload = JSON.stringify(body)
    const previous = retry.current
    const key =
      previous?.path === path && previous.payload === payload
        ? previous.key
        : crypto.randomUUID()
    retry.current = { path, payload, key }
    try {
      const response = await api<{ operationId: string }>(
        path,
        jsonBody(body, key),
      )
      retry.current = null
      return response
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) retry.current = null
      throw error
    }
  }
}
