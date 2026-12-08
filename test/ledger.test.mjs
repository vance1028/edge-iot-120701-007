import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { Ledger } from '../src/ledger.mjs'
import { ingest } from '../src/protocol.mjs'

const site = JSON.parse(await readFile('data/site.json', 'utf8'))
const day = JSON.parse(await readFile('data/workday.json', 'utf8'))
const specs = new Map(site.devices.map(device => [device.name, device]))

function historyLedger() {
  const ledger = new Ledger(site.site)
  const { observations } = ingest(day.events.filter(e => e.received < 85), specs)
  for (const observation of observations) {
    ledger.apply(observation, observation.kind === 'downlink' ? { purpose: 'surface' } : {})
  }
  return ledger
}

test('粗网格单元说明实际保留的误差，边缘降采样批次边缘加倍', () => {
  const ledger = historyLedger()
  const cells = Object.fromEntries(ledger.analyze().map(c => [`${c.track}/${c.block}`, c]))
  assert.equal(cells['71/7'].retainedErrorCm, 40) // 压缩档1，边缘方式1
  assert.equal(cells['71/7'].granularity, 'coarse')
  assert.equal(cells['71/8'].edgeDownsampled, true) // 压缩档2，边缘方式2
})

test('条纹缺口与姿态变化不得当作冰移动', () => {
  const ledger = historyLedger()
  const cells = Object.fromEntries(ledger.analyze().map(c => [`${c.track}/${c.block}`, c]))
  assert.equal(cells['71/8'].stripeGap, true) // 实收 9/12
  assert.equal(cells['71/8'].citable, false)
  assert.equal(cells['72/9'].attitudeShift, false) // 测线72首块，建立姿态基准
  const vetoes = ledger.movementScreen(cells['71/8'])
  assert.ok(vetoes.some(v => v.includes('条纹缺口')))
  // 人为造一个姿态变化单元：同测线第二块姿态号不同
  ledger.apply({ kind: 'observed', shiftTime: 90, values: { track: 71, block: 10, elevationCm: 500, attitude: 2, profile: 1, generation: 4 } })
  const shifted = ledger.analyze().find(c => c.block === 10)
  assert.equal(shifted.attitudeShift, true)
  assert.ok(ledger.movementScreen(shifted).some(v => v.includes('姿态')))
})

test('参考靶可晚于数据到达，按适用时基匹配；未证匹配不得写作冰裂变化', () => {
  const ledger = historyLedger()
  const cells = Object.fromEntries(ledger.analyze().map(c => [`${c.track}/${c.block}`, c]))
  // 块7 数据先于靶2 到达，但块7 采用时基11，锚于靶1
  assert.equal(cells['71/7'].anchor.targetId, 1)
  assert.equal(cells['71/7'].citable, true)
  assert.equal(ledger.targetShift().shifted, true) // 靶1(18,22) → 靶2(20,25)
  for (const cell of ledger.analyze()) {
    assert.ok(ledger.movementScreen(cell).length > 0) // 任何单元都有否决项，永不写冰裂变化
  }
})

test('较早的粗判版本保留，追加原始块只产生新版本且落原时刻', () => {
  const ledger = historyLedger()
  const v1 = ledger.commitJudgment('粗判', 31)
  const before = v1.cells.find(c => c.track === 71 && c.block === 8)
  assert.equal(before.stripeGap, true)
  ledger.apply({ kind: 'downlink', shiftTime: 86, values: { window: 3, block: 8, bytesSent: 91, phase: 2, timebase: 11 } }, { purpose: 'raw' })
  ledger.apply({ kind: 'received', shiftTime: 92, values: { track: 71, block: 8, bytesReceived: 91, precision: 2, ack: 43 } })
  const raw = ledger.appendRaw(71, 8, [514, 518], { at: 92 })
  assert.equal(raw.epoch, 29) // 落原时刻，不是补传时刻 92
  assert.equal(raw.timebase, 11) // 原时基，不随已偏移的参考靶改锚
  const v2 = ledger.commitJudgment('补传后', 102)
  const after = v2.cells.find(c => c.track === 71 && c.block === 8)
  assert.equal(after.granularity, 'raw')
  assert.equal(after.retainedErrorCm, 6)
  assert.equal(after.citable, true)
  assert.equal(after.epoch, 29)
  // 旧版本原样保留
  assert.equal(ledger.judgments[0].cells.find(c => c.block === 8).stripeGap, true)
  assert.equal(ledger.judgments.length, 2)
})

test('参数下行不算地表数据，校准摘要只记测线级校准', () => {
  const ledger = historyLedger()
  ledger.apply({ kind: 'downlink', shiftTime: 86, values: { window: 3, block: 9, bytesSent: 36, phase: 1, timebase: 12 } }, { purpose: 'params', track: 72 })
  ledger.apply({ kind: 'received', shiftTime: 92, values: { track: 72, block: 9, bytesReceived: 54, precision: 1, ack: 43 } }, { purpose: 'calibration' })
  const cell = ledger.analyze().find(c => c.track === 72 && c.block === 9)
  assert.equal(cell.reception, 'none')
  assert.equal(cell.citable, false)
  assert.equal(ledger.trackCalibration.get(72).bytes, 54)
})
