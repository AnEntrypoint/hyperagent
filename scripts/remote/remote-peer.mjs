import fs from 'node:fs'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { deriveKeyPair, randomSeed } from 'sharesies/src/keys.js'
import { formatInvite, parseInvite } from 'sharesies/src/invite.js'

const PROTOCOL = 'hyperagent-bridge/1'
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const QUERY_VALUE = /^[A-Za-z0-9._:,@/+=-]{0,256}$/
const HEAD_LIMIT = 16384
const CHUNK = 65536
const PASSED_QUERY = ['mode', 'kinds', 'model', 'resume', 'continue', 'fork']

const fromSharesies = createRequire(fileURLToPath(import.meta.resolve('sharesies/src/keys.js')))
const Protomux = fromSharesies('protomux')
const c = fromSharesies('compact-encoding')

function say(line) {
  process.stderr.write('remote-peer: ' + line + '\n')
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const staged = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(staged, text, { mode: 0o600 })
  fs.renameSync(staged, file)
}

function dhtOptions() {
  const listed = (process.env.HYPERAGENT_DHT_BOOTSTRAP || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (!listed.length) return {}
  return {
    bootstrap: listed.map((entry) => {
      const at = entry.lastIndexOf(':')
      return { host: entry.slice(0, at), port: Number(entry.slice(at + 1)) }
    })
  }
}

function sendChunks(message, data) {
  for (let at = 0; at < data.length; at += CHUNK) message.send(data.subarray(at, at + CHUNK))
}

function openChannel(mux, id, { onopen, ondata, onclose }) {
  const channel = mux.createChannel({
    protocol: PROTOCOL,
    id,
    unique: false,
    onopen,
    onclose,
    messages: [{ encoding: c.raw, onmessage: ondata }]
  })
  if (!channel) return null
  channel.open()
  return channel
}

function hostIdentity(orchHome, name, renew) {
  const file = path.join(orchHome, 'hosted', name + '.json')
  let saved = null
  if (!renew) {
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {}
  }
  if (!saved || !/^[0-9a-f]{64}$/.test(saved.host || '') || !/^[0-9a-f]{64}$/.test(saved.invite || '')) {
    saved = { host: randomSeed(), invite: randomSeed() }
    writePrivate(file, JSON.stringify(saved) + '\n')
  }
  return saved
}

function bridgePort(orchHome, fallback) {
  try {
    const recorded = fs.readFileSync(path.join(orchHome, 'server.port'), 'utf8').trim()
    if (/^\d+$/.test(recorded)) return Number(recorded)
  } catch {}
  return Number(fallback)
}

function parseHead(buffer) {
  const end = buffer.indexOf('\r\n\r\n')
  if (end < 0) return null
  const lines = buffer.subarray(0, end).toString('latin1').split('\r\n')
  const [method, target, version] = lines[0].split(' ')
  const headers = []
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()])
  }
  return { method, target: target || '', version: version || 'HTTP/1.1', headers, rest: buffer.subarray(end + 4) }
}

function headerOf(head, name) {
  const found = head.headers.find(([key]) => key.toLowerCase() === name)
  return found ? found[1] : ''
}

function rebuiltHead(head, target, port, keep) {
  const lines = [head.method + ' ' + target + ' ' + head.version, 'Host: 127.0.0.1:' + port]
  for (const [key, value] of head.headers) {
    const lower = key.toLowerCase()
    if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'transfer-encoding') continue
    lines.push(key + ': ' + value)
  }
  lines.push('Connection: ' + (keep ? 'Upgrade' : 'close'))
  return Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1')
}

function plainResponse(status, reason, body, contentType = 'text/plain; charset=utf-8') {
  const payload = Buffer.from(body)
  return Buffer.concat([
    Buffer.from(
      'HTTP/1.1 ' + status + ' ' + reason + '\r\nServer: ccbridge\r\nContent-Type: ' + contentType +
        '\r\nContent-Length: ' + payload.length + '\r\nConnection: close\r\n\r\n',
      'latin1'
    ),
    payload
  ])
}

function listSessions(port) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/sessions', timeout: 10000 }, (response) => {
      const parts = []
      response.on('data', (d) => parts.push(d))
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(parts).toString('utf8')))
        } catch (err) {
          reject(err)
        }
      })
    })
    request.on('timeout', () => request.destroy(new Error('bridge timed out')))
    request.on('error', reject)
  })
}

function decideRequest(head, hosted) {
  const url = new URL(head.target, 'http://bridge')
  if (head.method === 'GET' && url.pathname === '/sessions') {
    const as = url.searchParams.get('as') || hosted.name
    if (!NAME.test(as)) return { refuse: 400, why: 'bad name' }
    return { kind: 'list', as }
  }
  if (head.method === 'DELETE' && url.pathname.startsWith('/sessions/') && !url.pathname.slice(10).includes('/')) {
    return { kind: 'pipe', target: '/sessions/' + encodeURIComponent(hosted.name), upgrade: false }
  }
  if (head.method === 'GET' && url.pathname === '/ws' && headerOf(head, 'upgrade').toLowerCase() === 'websocket') {
    const query = new URLSearchParams()
    query.set('session', hosted.name)
    query.set('harness', hosted.harness)
    query.set('cwd', hosted.cwd)
    for (const key of PASSED_QUERY) {
      const value = url.searchParams.get(key)
      if (value === null) continue
      if (!QUERY_VALUE.test(value)) return { refuse: 400, why: 'bad ' + key }
      query.set(key, value)
    }
    return { kind: 'pipe', target: '/ws?' + query.toString(), upgrade: true }
  }
  return { refuse: 403, why: 'only this peer\'s session is reachable' }
}

function acceptTrust(hosted) {
  if (!hosted.hyperagent) return
  spawnSync(hosted.hyperagent, ['host-peer', hosted.project, '--name', hosted.name, '--harness', hosted.harness, '--trust-only'], {
    stdio: 'ignore',
    timeout: 20000
  })
}

function serveChannel(mux, id, hosted) {
  let pending = Buffer.alloc(0)
  let bridge = null
  let decided = false
  let done = false
  let channel = null
  let upgraded = false
  const queued = []
  const finish = () => {
    if (done) return
    done = true
    try { bridge?.destroy() } catch {}
    try { channel?.close() } catch {}
  }
  const reply = (bytes) => {
    sendChunks(channel.messages[0], bytes)
    setTimeout(finish, 50)
  }
  const decide = async () => {
    const head = parseHead(pending)
    if (!head) {
      if (pending.length > HEAD_LIMIT) reply(plainResponse(431, 'Request Header Fields Too Large', 'head too large\n'))
      return
    }
    decided = true
    const length = Number(headerOf(head, 'content-length') || 0)
    if (length > 0 || headerOf(head, 'transfer-encoding')) return reply(plainResponse(400, 'Bad Request', 'no bodies\n'))
    const choice = decideRequest(head, hosted)
    if (choice.refuse) return reply(plainResponse(choice.refuse, choice.refuse === 403 ? 'Forbidden' : 'Bad Request', choice.why + '\n'))
    const port = bridgePort(hosted.orchHome, hosted.port)
    if (choice.kind === 'list') {
      try {
        const all = await listSessions(port)
        const mine = all && typeof all === 'object' ? all[hosted.name] : null
        const shown = mine ? { [choice.as]: mine } : {}
        return reply(plainResponse(200, 'OK', JSON.stringify(shown), 'application/json'))
      } catch (err) {
        return reply(plainResponse(502, 'Bad Gateway', 'bridge unreachable: ' + err.message + '\n'))
      }
    }
    if (choice.upgrade && hosted.harness.startsWith('claude')) {
      const all = await listSessions(port).catch(() => ({}))
      if (!all?.[hosted.name]?.alive) acceptTrust(hosted)
    }
    bridge = net.connect({ host: '127.0.0.1', port })
    bridge.on('error', (err) => {
      if (!done) {
        try { sendChunks(channel.messages[0], plainResponse(502, 'Bad Gateway', 'bridge unreachable: ' + err.message + '\n')) } catch {}
      }
      finish()
    })
    bridge.on('data', (d) => sendChunks(channel.messages[0], d))
    bridge.on('close', finish)
    bridge.write(rebuiltHead(head, choice.target, port, choice.upgrade))
    if (choice.upgrade && head.rest.length) bridge.write(head.rest)
    if (choice.upgrade) {
      for (const early of queued) bridge.write(early)
      upgraded = true
    }
    queued.length = 0
  }
  channel = openChannel(mux, id, {
    ondata(data) {
      if (done) return
      if (!decided) {
        pending = Buffer.concat([pending, data])
        decide().catch((err) => {
          say('request failed: ' + err.message)
          finish()
        })
        return
      }
      if (upgraded) bridge.write(data)
      else queued.push(data)
    },
    onclose: finish
  })
}

async function host(argv) {
  const [orchHome, project, name, harness, cwd, port, hyperagent] = argv
  const renew = argv.includes('--new-invite')
  if (!orchHome || !NAME.test(name || '') || !cwd || !/^\d+$/.test(port || '')) {
    throw new Error('usage: remote-peer.mjs host <orch home> <project> <name> <harness> <cwd> <bridge port> [hyperagent] [--new-invite]')
  }
  const seeds = hostIdentity(orchHome, name, renew)
  const { keyPair: guest, DHT } = await deriveKeyPair(seeds.invite)
  const keyPair = DHT.keyPair(Buffer.from(seeds.host, 'hex'))
  const hostKey = keyPair.publicKey.toString('hex')
  const hosted = { orchHome, project, name, harness, cwd, port, hyperagent: hyperagent && !hyperagent.startsWith('--') ? hyperagent : '' }
  const node = new DHT(dhtOptions())
  const sockets = new Set()
  const server = node.createServer({
    firewall: (remoteKey) => !remoteKey.equals(guest.publicKey)
  })
  server.on('connection', (socket) => {
    if (!socket.remotePublicKey.equals(guest.publicKey)) return socket.destroy()
    sockets.add(socket)
    socket.setKeepAlive(5000)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    const mux = new Protomux(socket)
    mux.pair({ protocol: PROTOCOL }, (id) => serveChannel(mux, id, hosted))
    say('controller connected')
  })
  await server.listen(keyPair)
  process.stdout.write(
    'hyperagent remote peer "' + name + '" (' + harness + ') in ' + cwd + '\n' +
      'Host key: ' + hostKey + '\n' +
      'Input invite (a credential: whoever holds it drives this agent as you):\n' +
      formatInvite(seeds.invite, hostKey) + '\n' +
      'On the controlling machine: hyperagent remote add ' + name + ' -   (then paste the invite)\n'
  )
  const stop = async () => {
    for (const socket of sockets) socket.destroy()
    await Promise.race([server.close(), new Promise((resolve) => setTimeout(resolve, 1500))]).catch(() => {})
    await Promise.race([node.destroy(), new Promise((resolve) => setTimeout(resolve, 1500))]).catch(() => {})
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('SIGHUP', stop)
}

function readRemote(orchHome, name) {
  const all = JSON.parse(fs.readFileSync(path.join(orchHome, 'remotes.json'), 'utf8'))
  const entry = all[name]
  const invite = entry && parseInvite(entry.invite)
  if (!invite) throw new Error('no remote peer named ' + name + ' in remotes.json')
  return invite
}

async function connect(argv) {
  const [orchHome, name] = argv
  if (!orchHome || !NAME.test(name || '')) throw new Error('usage: remote-peer.mjs connect <orch home> <name>')
  const invite = readRemote(orchHome, name)
  const { keyPair, DHT } = await deriveKeyPair(invite.seed)
  const hostKey = Buffer.from(invite.hostKey, 'hex')
  const node = new DHT(dhtOptions())
  let link = null
  const linkUp = () => {
    if (link && !link.closed) return link
    const socket = node.connect(hostKey, { keyPair })
    const current = { socket, mux: new Protomux(socket), closed: false, streams: new Set() }
    socket.setKeepAlive(5000)
    socket.on('error', (err) => say('link error: ' + (err.code || err.message)))
    socket.on('open', () => say('link open'))
    socket.on('close', () => {
      current.closed = true
      for (const tcp of current.streams) tcp.destroy()
    })
    link = current
    return current
  }
  const server = net.createServer((tcp) => {
    tcp.pause()
    tcp.on('error', () => {})
    const current = linkUp()
    current.streams.add(tcp)
    let channel = null
    const ended = () => {
      current.streams.delete(tcp)
      tcp.destroy()
    }
    channel = openChannel(current.mux, randomBytes(8), {
      onopen() {
        tcp.resume()
      },
      ondata(data) {
        tcp.write(data)
      },
      onclose() {
        tcp.end()
        setTimeout(ended, 1000).unref()
      }
    })
    if (!channel) return ended()
    tcp.on('data', (d) => sendChunks(channel.messages[0], d))
    tcp.on('close', () => {
      current.streams.delete(tcp)
      try { channel.close() } catch {}
    })
  })
  const dir = path.join(orchHome, 'remote')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  server.listen(0, '127.0.0.1', () => {
    writePrivate(path.join(dir, name + '.port'), String(server.address().port))
    writePrivate(path.join(dir, name + '.pid'), String(process.pid))
    say('listening for ' + name + ' on 127.0.0.1:' + server.address().port)
    linkUp()
  })
  const stop = async () => {
    try { fs.rmSync(path.join(dir, name + '.port'), { force: true }) } catch {}
    try { fs.rmSync(path.join(dir, name + '.pid'), { force: true }) } catch {}
    server.close()
    await Promise.race([node.destroy(), new Promise((resolve) => setTimeout(resolve, 1500))]).catch(() => {})
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('SIGHUP', stop)
}

const [mode, ...rest] = process.argv.slice(2)
const run = mode === 'host' ? host : mode === 'connect' ? connect : null
if (!run) {
  say('usage: remote-peer.mjs host|connect ...')
  process.exit(2)
}
run(rest).catch((err) => {
  say(err.message)
  process.exit(1)
})
