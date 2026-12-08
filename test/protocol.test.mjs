import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { decodeEvent, ingest, toDeviceClock, toShiftTime } from '../src/protocol.mjs'

const site = JSON.parse(await readFile('data/site.json', 'utf8'))
const day = JSON.parse(await readFile('data/workday.json', 'utf8'))
const specs = new Map(site.devices.map(device => [device.name, device]))

test('设备钟按场地表偏移换算并处理 16 位回绕', () => {
  const observer = specs.get('observer')
  assert.equal(toShiftTime(0, observer.offset), 12) // 65524 + 12 回绕到 0
  assert.equal(toShiftTime(69, observer.offset), 81)
  assert.equal(toDeviceClock(12, observer.offset), 0)
  assert.equal(toShiftTime(toDeviceClock(65535, 3), 3), 65535)
})

test('交班记录全部事件的设备钟与班次标记时一致', () => {
  const { clockFlags } = ingest(day.events, specs)
  assert.deepEqual(clockFlags, [])
})

test('备用链路转来的同一采样被去重，先到者入账', () => {
  const { observations, duplicates } = ingest(day.events, specs)
  assert.equal(duplicates.length, 1)
  assert.equal(duplicates[0].key, 'radio/1/1')
  assert.equal(duplicates[0].relay, true)
  assert.equal(observations.filter(o => o.device === 'radio' && o.sequence === 1).length, 1)
})

test('字段宽度与设备表不符即拒绝', () => {
  assert.throws(() => decodeEvent({ device: 'radio', boot: 1, sequence: 9, reference: 0, received: 0, clock: 0, values: [1, 2] }, specs))
})
