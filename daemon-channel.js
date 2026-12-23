import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version
export const protocol = 1
export const disconnected = '后台重连中，暂时无法确认服务状态，请稍后重试。'
export const nonce = () => randomBytes(32).toString('hex')

export function scopeFor(storeFile) {
  const { username, homedir } = userInfo()
  const id = createHash('sha256').update(JSON.stringify([username, homedir, resolve(storeFile)].map(s => s.toLowerCase())))
    .digest('hex').slice(0, 32)
  const directory = join(dirname(resolve(storeFile)), '.runner-' + id)
  return { directory, file: join(directory, 'daemon.json'), pipe: '\\\\.\\pipe\\dsh-f10-runner-' + id }
}

export async function readOwner(scope) {
  try {
    const info = JSON.parse(await readFile(scope.file, 'utf8'))
    if (!info.instanceId || !/^[a-f0-9]{64}$/.test(info.token) || !Number.isSafeInteger(info.pid)) throw new Error(disconnected)
    return info
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function proof(owner, side, challenge) {
  return createHmac('sha256', owner.token).update([side, owner.instanceId, challenge].join('/')).digest('hex')
}

function verify(expected, actual) {
  if (!/^[a-f0-9]{64}$/.test(actual) || !timingSafeEqual(Buffer.from(expected), Buffer.from(actual))) {
    throw new Error('后台身份校验失败')
  }
}

// The pipe name is public. Neither end sends the secret; prove possession before exchanging actions or logs.
export function channel(socket, owner, server, dispatch) {
  const pending = new Map()
  const challenge = nonce()
  let authenticated = false
  let buffer = ''
  const ready = Promise.withResolvers()
  const timer = setTimeout(() => socket.destroy(), 4000)
  socket.setEncoding('utf8')
  socket.on('error', error => {
    if (!server && error.syscall === 'connect' && error.code === 'ENOENT') ready.reject(error)
    socket.destroy()
  })
  socket.once('close', () => {
    clearTimeout(timer)
    const error = new Error(disconnected)
    ready.reject(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  })

  function send(data) {
    const text = JSON.stringify(data)
    if (Buffer.byteLength(text) > (server ? 64 : 4) * 1024 * 1024) throw new Error('后台消息过大')
    if (socket.destroyed) throw new Error(disconnected)
    socket.write(text + '\n')
  }

  function accept(msg) {
    if (!authenticated) {
      if (server) {
        verify(proof(owner, 'client', challenge), msg.proof)
        send({ proof: proof(owner, 'server', msg.challenge) })
      } else if (msg.challenge) {
        send({ challenge, proof: proof(owner, 'client', msg.challenge) })
        return
      } else {
        verify(proof(owner, 'server', challenge), msg.proof)
      }
      clearTimeout(timer)
      authenticated = true
      ready.resolve()
      return
    }
    if (msg.instanceId !== owner.instanceId || typeof msg.id !== 'string') throw new Error(disconnected)
    if (msg.method) {
      const reply = { id: msg.id, instanceId: owner.instanceId }
      Promise.resolve().then(() => dispatch(msg.method, msg.data, msg.id))
        .then(result => send({ ...reply, result }))
        .catch(error => {
          if (!socket.destroyed) send({ ...reply, error: String(error.message).slice(0, 4096) })
        })
      return
    }
    const request = pending.get(msg.id)
    if (request) {
      pending.delete(msg.id)
      if (msg.error) request.reject(new Error(msg.error))
      else request.resolve(msg.result)
    }
  }

  socket.on('data', chunk => {
    try {
      buffer += chunk
      const limit = authenticated ? (server ? 4 : 64) * 1024 * 1024 : 4096
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        if (index > limit || Buffer.byteLength(buffer.slice(0, index)) > limit) throw new Error()
        accept(JSON.parse(buffer.slice(0, index)))
        buffer = buffer.slice(index + 1)
      }
      if (buffer.length > limit) throw new Error()
    } catch {
      socket.destroy()
    }
  })
  if (server) send({ challenge })
  return {
    socket, ready: ready.promise,
    async call(method, data, timeout = 5000, id = randomUUID()) {
      await ready.promise
      const request = Promise.withResolvers()
      send({ id, instanceId: owner.instanceId, method, data })
      pending.set(id, request)
      const deadline = timeout && setTimeout(() => socket.destroy(), timeout)
      try { return await request.promise } finally { clearTimeout(deadline) }
    },
  }
}
