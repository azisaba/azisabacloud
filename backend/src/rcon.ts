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

const maxReceivedBytes = 2 * 1024 * 1024
const maxOutputBytes = 1024 * 1024

export function sendRconCommand(host: string, password: string, text: string, port = 25575) {
  return new Promise<string>((resolve, reject) => {
    const socket = new Socket()
    // Received data stays in a chunk list and is copied only once per frame,
    // so tiny TCP segments from a tenant server cannot cause quadratic copying.
    const chunks: Buffer[] = []
    let buffered = 0
    let received = 0
    let authenticated = false
    const output: Buffer[] = []
    let outputBytes = 0
    let sentEndMarker = false
    const timer = setTimeout(() => socket.destroy(unavailable('RCON_TIMEOUT')), 10_000)
    socket.on('close', () => { clearTimeout(timer); reject(unavailable('RCON_CLOSED')) })
    socket.on('error', (error) => reject(error instanceof ApiError ? error : unavailable('RCON_SOCKET_ERROR', error)))

    function take(size: number) {
      if (chunks[0].length < size) {
        const merged = Buffer.concat(chunks, buffered)
        chunks.length = 0
        chunks.push(merged)
      }
      const first = chunks[0]
      if (first.length === size) chunks.shift()
      else chunks[0] = first.subarray(size)
      buffered -= size
      return first.subarray(0, size)
    }

    function peekLength() {
      if (chunks[0].length < 4) {
        const merged = Buffer.concat(chunks, buffered)
        chunks.length = 0
        chunks.push(merged)
      }
      return chunks[0].readInt32LE(0)
    }

    socket.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (received > maxReceivedBytes) return socket.destroy(unavailable('RCON_OUTPUT_LIMIT'))
      chunks.push(chunk)
      buffered += chunk.length
      while (buffered >= 4) {
        const length = peekLength()
        if (length < 10 || length > 65536) return socket.destroy(unavailable('RCON_INVALID_FRAME'))
        if (buffered < length + 4) return
        const frame = take(length + 4)
        const id = frame.readInt32LE(4)
        const type = frame.readInt32LE(8)
        const data = frame.subarray(12, length + 2)
        if (id === -1) return socket.destroy(unavailable('RCON_AUTH_REJECTED'))
        if (!authenticated && id === 1 && type === 2) {
          authenticated = true
          socket.write(packet(2, 2, text))
        } else if (authenticated && id === 2) {
          outputBytes += data.length
          if (outputBytes > maxOutputBytes) return socket.destroy(unavailable('RCON_OUTPUT_LIMIT'))
          output.push(Buffer.from(data))
          // Minecraft processes one request per socket read. Wait for the first reply
          // before sending the marker, which is processed after all command output.
          if (!sentEndMarker) {
            sentEndMarker = true
            socket.write(packet(3, 2, ''))
          }
        } else if (authenticated && id === 3) {
          resolve(Buffer.concat(output, outputBytes).toString('utf8'))
          return socket.destroy()
        }
      }
    })
    socket.connect(port, host, () => socket.write(packet(1, 3, password)))
  })
}
