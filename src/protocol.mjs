// 设备字段次序与《接线》/设备表一致；交班记录与实时应答都按此解码。
export const FIELD_MAP = {
  observer: ['track', 'block', 'elevationCm', 'attitude', 'profile', 'generation'],
  radio: ['window', 'block', 'bytesSent', 'phase', 'timebase'],
  target: ['targetId', 'x', 'y', 'timebase', 'valid'],
  station: ['track', 'block', 'bytesReceived', 'precision', 'ack'],
}

export const KIND = { observer: 'observed', radio: 'downlink', target: 'target', station: 'received' }

const MOD = 65536

// 设备钟是独立本机秒，偏移由场地表提供，钟与序号都可回绕（16 位）。
export function toShiftTime(clock, offset) {
  return (((clock - offset) % MOD) + MOD) % MOD
}

export function toDeviceClock(shiftTime, offset) {
  return (((shiftTime + offset) % MOD) + MOD) % MOD
}

export function decodeEvent(event, specs) {
  const spec = specs.get(event.device)
  if (!spec) throw new Error(`交班记录出现未登记设备 ${event.device}`)
  const fields = FIELD_MAP[event.device]
  if (!Array.isArray(event.values) || event.values.length !== fields.length) {
    throw new Error(`${event.device} 记录宽度 ${event.values?.length} 与设备表 ${fields.length} 不符`)
  }
  const values = Object.fromEntries(fields.map((field, index) => [field, event.values[index]]))
  const shiftTime = toShiftTime(event.clock, spec.offset)
  return {
    kind: KIND[event.device],
    device: event.device,
    boot: event.boot,
    sequence: event.sequence,
    reference: event.reference,
    received: event.received,
    shiftTime,
    clockOk: Math.abs(shiftTime - event.reference) <= spec.maxErrorSeconds,
    relay: Boolean(event.relay),
    values,
  }
}

// 接入一批交班事件：按网关到达秒排序，按 设备/重启号/序号 去重（备用链路可能转来同一采样，
// 先到者为准，后到者记入 duplicates 不重复入账），并核对设备钟与班次标记时的偏差。
export function ingest(events, specs) {
  const seen = new Map()
  const observations = []
  const duplicates = []
  const clockFlags = []
  for (const event of [...events].sort((a, b) => a.received - b.received)) {
    const observation = decodeEvent(event, specs)
    if (!observation.clockOk) clockFlags.push(observation)
    const key = `${event.device}/${event.boot}/${event.sequence}`
    if (seen.has(key)) {
      duplicates.push({ key, received: event.received, relay: observation.relay })
      continue
    }
    seen.set(key, observation)
    observations.push(observation)
  }
  return { observations, duplicates, clockFlags }
}
