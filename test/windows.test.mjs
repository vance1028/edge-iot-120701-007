import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { EdgeBoxBook } from '../src/edgebox.mjs'
import { WindowBudget, finalWindowChoices, windowIndexOf } from '../src/windows.mjs'

const site = JSON.parse(await readFile('data/site.json', 'utf8'))
const { session } = site.site

test('末窗预算：A 或 B 各自可行，A+B 超预算被拒', () => {
  const choices = finalWindowChoices(session)
  assert.equal(choices.A.bytes, 91)
  assert.equal(choices.B.bytes, 90)
  const budget = new WindowBudget(session.lastWindowBudget)
  budget.spend(choices.A.bytes, 'A')
  assert.equal(budget.remaining, 5)
  assert.throws(() => budget.spend(choices.B.bytes, 'B'), /超出本窗预算/)
  const other = new WindowBudget(session.lastWindowBudget)
  other.spend(36, '参数')
  other.spend(54, '校准摘要')
  assert.equal(other.remaining, 6)
  assert.throws(() => other.spend(91, 'A'), /超出本窗预算/)
})

test('通联窗归属按班次标记时判定', () => {
  assert.equal(windowIndexOf(session.slots, 11), 0)
  assert.equal(windowIndexOf(session.slots, 60), 1)
  assert.equal(windowIndexOf(session.slots, 101), 2)
  assert.equal(windowIndexOf(session.slots, 30), -1)
})

test('地面实收不等于盒端已回收；回收只能显式发生', () => {
  const book = new EdgeBoxBook()
  book.noteObserved(71, 4)
  book.retain(8, [514, 518, 519], 4)
  book.noteSent({ window: 2, block: 8, bytes: 12, timebase: 11, phase: 1, purpose: 'surface', at: 48 })
  book.noteReceipt(71, 8, 12, 60) // 地面实收，盒端保留状态不变
  let readback = book.readback()
  assert.equal(readback.retained.find(r => r.block === 8).reclaimed, false)
  assert.deepEqual(readback.generations, { 71: 4 })
  assert.deepEqual(book.sentRanges(8).map(s => [s.window, s.bytes]), [[2, 12]])
  book.reclaim(8)
  readback = book.readback()
  assert.equal(readback.retained.find(r => r.block === 8).reclaimed, true)
})
