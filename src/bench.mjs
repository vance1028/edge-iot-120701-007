import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'

// 启动一个台架设备进程，端口传 0 由系统分配。
export async function startDevice(name, { port = 0, inventory = 'data/site.json', probe = 'bench/probe.mjs' } = {}) {
  const child = spawn(process.execPath, [probe, name, String(port), inventory], { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const [started] = await once(lines, 'line')
  lines.close()
  const ready = JSON.parse(started)
  return {
    name,
    wire: ready.wire,
    port: ready.port,
    child,
    async stop() {
      if (child.exitCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
    },
  }
}

// 向一台设备发一次请求并等一行/一次应答。
export async function request(device, message, timeoutMs = 2500) {
  const body = JSON.stringify(message)
  const signal = AbortSignal.timeout(timeoutMs)
  if (device.wire === 'http') {
    const response = await fetch(`http://127.0.0.1:${device.port}/register`, { method: 'POST', body, signal })
    if (response.status !== 200) throw new Error(`${device.name} 应答状态 ${response.status}`)
    return response.json()
  }
  const socket = connect(device.port, '127.0.0.1')
  const lines = createInterface({ input: socket })
  try {
    await once(socket, 'connect', { signal })
    const reply = once(lines, 'line', { signal })
    socket.write(body + '\n')
    return JSON.parse((await reply)[0])
  } finally {
    lines.close()
    socket.destroy()
  }
}

// 一组台架设备的会话：按设备表全部拉起，提供 read/sample/config 与统一 id。
export class Bench {
  static async up(inventory = 'data/site.json', probe = 'bench/probe.mjs') {
    const site = JSON.parse(await readFile(inventory, 'utf8'))
    const handles = new Map()
    try {
      for (const spec of site.devices) {
        handles.set(spec.name, { ...(await startDevice(spec.name, { inventory, probe })), spec })
      }
    } catch (error) {
      await Promise.all([...handles.values()].map(handle => handle.stop()))
      throw error
    }
    return new Bench(site, handles)
  }

  constructor(site, handles) {
    this.site = site
    this.handles = handles
    this.nextId = 0
  }

  specs() {
    return new Map(this.site.devices.map(device => [device.name, device]))
  }

  async call(name, verb, more = {}) {
    const handle = this.handles.get(name)
    if (!handle) throw new Error(`未知设备 ${name}`)
    this.nextId = (this.nextId + 1) & 65535
    const reply = await request(handle, { id: this.nextId, verb, ...more })
    if (reply.name !== name) throw new Error(`应答来自 ${reply.name}，应为 ${name}`)
    return reply
  }

  read(name) {
    return this.call(name, 'read')
  }

  sample(name, clock, values, samples) {
    return this.call(name, 'sample', samples === undefined ? { clock, values } : { clock, values, samples })
  }

  async config(name, clock, values) {
    const reply = await this.call(name, 'config', { clock, values })
    if (reply.status !== 'ok') throw new Error(`指令被 ${name} 拒绝：${reply.status}`)
    return reply
  }

  async stop() {
    await Promise.all([...this.handles.values()].map(handle => handle.stop()))
  }
}
