import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runShift } from '../src/shift.mjs'

// 端到端：真实拉起四台台架设备，接收岗实办末窗选择，发真正指令并读回。

test('选择A：补传块8原始片段，落原时刻；测线72等下一窗', { timeout: 20000 }, async () => {
  const { report, budget } = await runShift({ choice: 'A' })
  assert.equal(budget.spent, 91)
  assert.ok(report.开机互核.every(c => c.matchesRecord))
  assert.equal(report.转发去重.length, 1) // 备用链路迟到的 radio/1/1
  assert.equal(report.状态端查收.不占窗口预算, true)
  assert.equal(report.状态端查收.盒端仍持有原始块, true)

  const orders = Object.fromEntries(report.工单答复.map(o => [o.id, o]))
  assert.equal(orders['coarse-71'].状态, '已答复') // 一次通联后给出粗判，兑现承诺
  assert.ok(orders['coarse-71'].未逾期)
  assert.equal(orders.detail.状态, '已答复')
  assert.match(orders.detail.答复, /落原时刻29/)
  assert.match(orders.detail.答复, /不得写作冰裂变化/)
  assert.equal(orders['next-track'].状态, '需等待') // 不能替上一轮补历史，反之亦然
  assert.equal(orders['later-read'].状态, '已答复')
  assert.match(orders['later-read'].答复, /未回收/)

  const next = report.下一次研究申请
  const coverage = next.可引用覆盖.map(c => `${c.测线}/${c.块}`)
  assert.deepEqual(coverage, ['71/7', '71/8'])
  const block8 = next.可引用覆盖.find(c => c.块 === 8)
  assert.equal(block8.保留误差厘米, 6)
  assert.equal(block8.时刻, 29) // 原时刻
  assert.equal(next.冰裂变化.结论, '无')
  assert.ok(next.需等待.some(w => w.事项.includes('测线 72')))
  // 地面实收后盒端仍未回收
  const retained = report.盒端回读.retained.find(r => r.block === 8)
  assert.equal(retained.reclaimed, false)
  // 判读版本：旧粗判保留，末窗后块8转为可引用
  assert.deepEqual(report.判读版本.map(j => j.可引用单元), [1, 1, 2])
})

test('选择B：测线72参数与校准摘要落实；块8历史补不上', { timeout: 20000 }, async () => {
  const { report, budget } = await runShift({ choice: 'B' })
  assert.equal(budget.spent, 90) // 36 参数 + 54 校准摘要
  const orders = Object.fromEntries(report.工单答复.map(o => [o.id, o]))
  assert.equal(orders['next-track'].状态, '已答复')
  assert.match(orders['next-track'].答复, /校准摘要已实收/)
  assert.equal(orders.detail.状态, '需等待')
  assert.match(orders.detail.答复, /条纹缺口/)
  assert.match(orders.detail.答复, /未回收/)

  const next = report.下一次研究申请
  assert.deepEqual(next.可引用覆盖.map(c => `${c.测线}/${c.块}`), ['71/7'])
  const block8 = next.不得引用.find(c => c.测线 === 71 && c.块 === 8)
  assert.match(block8.原因.join(''), /条纹缺口/)
  const block9 = next.不得引用.find(c => c.测线 === 72)
  assert.match(block9.原因.join(''), /无有效下行/)
  assert.ok(next.需等待.some(w => w.事项.includes('块 8')))
  assert.equal(next.冰裂变化.结论, '无')
  assert.deepEqual(report.判读版本.map(j => j.可引用单元), [1, 1, 1])
})

test('末窗只能二选一，其他选择直接拒绝', { timeout: 20000 }, async () => {
  await assert.rejects(() => runShift({ choice: 'C' }), /只能二选一/)
})
