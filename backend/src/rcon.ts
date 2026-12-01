import { Socket } from 'node:net'
import { ApiError } from './errors.ts'

const unavailable = (reason: string, cause?: unknown) =>
  new ApiError(502, 'rcon_unavailable', 'Minecraft RCON is unavailable', {
    cause: Object.assign(new Error(reason, { cause }), { code: reason }),
  })

function packet(id: number, type: number, text: string) {
  const payload = Buffer.from(text)
  const frame = Buffer.alloc(payload.length + 14)
  frame.writeInt32LE(frame.length - 4, 0)
  frame.writeInt32LE(id, 4)
  frame.writeInt32LE(type, 8)
  payload.copy(frame, 12)
  return frame
}

export function sendRconCommand(host: string, password: string, text: string, port = 25575) {
  return new Promise<string>((resolve, reject) => {
    const socket = new Socket()
    let pending = Buffer.alloc(0)
    let authenticated = false
    let output = Buffer.alloc(0)
    let sentEndMarker = false
    const timer = setTimeout(() => socket.destroy(unavailable('RCON_TIMEOUT')), 10_000)
    socket.on('close', () => { clearTimeout(timer); reject(unavailable('RCON_CLOSED')) })
    socket.on('error', (error) => reject(error instanceof ApiError ? error : unavailable('RCON_SOCKET_ERROR', error)))
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)])
      while (pending.length >= 4) {
        const length = pending.readInt32LE(0)
        if (length < 10 || length > 65536) return socket.destroy(unavailable('RCON_INVALID_FRAME'))
        if (pending.length < length + 4) return
        const id = pending.readInt32LE(4)
        const type = pending.readInt32LE(8)
        const data = pending.subarray(12, length + 2)
        pending = pending.subarray(length + 4)
        if (id === -1) return socket.destroy(unavailable('RCON_AUTH_REJECTED'))
        if (!authenticated && id === 1 && type === 2) {
          authenticated = true
          socket.write(packet(2, 2, text))
        } else if (authenticated && id === 2) {
          output = Buffer.concat([output, data])
          if (output.length > 1024 * 1024) return socket.destroy(unavailable('RCON_OUTPUT_LIMIT'))
          // Minecraft processes one request per socket read. Wait for the first reply
          // before sending the marker, which is processed after all command output.
          if (!sentEndMarker) {
            sentEndMarker = true
            socket.write(packet(3, 2, ''))
          }
        } else if (authenticated && id === 3) {
          resolve(output.toString('utf8'))
          return socket.destroy()
        }
      }
    })
    socket.connect(port, host, () => socket.write(packet(1, 3, password)))
  })
}
