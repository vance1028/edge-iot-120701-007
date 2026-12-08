#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { runShift } from './src/shift.mjs'
import { finalWindowChoices } from './src/windows.mjs'

const [command, ...rest] = process.argv.slice(2)
const flag = name => {
  const index = rest.indexOf(name)
  return index === -1 ? undefined : rest[index + 1]
}

const inventory = flag('--inventory') ?? 'data/site.json'
const site = JSON.parse(await readFile(inventory, 'utf8'))

if (command === 'menu' || (command === 'run' && !flag('--choice'))) {
  // 新设备与新测线一览：接收岗先看清手头有什么，再实办选择。
  const day = JSON.parse(await readFile(flag('--workday') ?? 'data/workday.json', 'utf8'))
  console.log('设备（场地表登记）：')
  for (const device of site.devices) console.log(`  ${device.name}  ${device.wire}  ${device.fields}`)
  console.log('测线与工单：')
  for (const order of day.orders) console.log(`  ${order.id}  测线${order.track}${order.block ? ` 块${order.block}` : ''}  登记于 ${order.at}${order.latest ? `  期限 ${order.latest}` : ''}`)
  const choices = finalWindowChoices(site.site.session)
  console.log(`末窗 ${JSON.stringify(site.site.session.slots.at(-1))} 预算 ${site.site.session.lastWindowBudget} 字节，只能二选一：`)
  for (const option of Object.values(choices)) console.log(`  ${option.id}  ${option.label}（${option.bytes} 字节）——${option.effect}`)
  if (command === 'run') {
    console.error('\n请用 --choice A 或 --choice B 实办选择')
    process.exit(1)
  }
  process.exit(0)
}

if (command === 'run') {
  const choice = flag('--choice')
  let result
  try {
    result = await runShift({
      choice,
      inventory,
      workday: flag('--workday') ?? 'data/workday.json',
      samples: flag('--samples') ?? 'data/samples.json',
    })
  } catch (error) {
    console.error(`实办失败：${error.message}`)
    process.exit(1)
  }
  const { report } = result
  if (rest.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
    process.exit(0)
  }
  printReport(report)
  process.exit(0)
}

console.error('用法：node cli.mjs menu | node cli.mjs run --choice A|B [--json]')
process.exit(1)

function printReport(report) {
  const line = '─'.repeat(60)
  console.log(line)
  console.log(`末窗选择 ${report.choice.id}：${report.choice.label}（${report.choice.bytes} 字节）`)
  console.log(`预算：总量 ${report.choice.预算.总量}，已用 ${report.choice.预算.已用}，剩余 ${report.choice.预算.剩余}`)
  for (const entry of report.choice.预算.明细) console.log(`  · ${entry.label} ${entry.bytes} 字节`)
  console.log(`开机互核：${report.开机互核.map(c => `${c.device}${c.matchesRecord ? '✓' : '✗'}`).join(' ')}；设备钟：${report.设备钟核对}`)
  console.log(`转发去重：${report.转发去重.map(d => d.key).join('、') || '无'}`)
  console.log('末窗执行：')
  for (const step of report.末窗执行) console.log(`  [${step.at}] ${step.command}`)
  console.log('判读版本（旧判保留）：')
  for (const j of report.判读版本) console.log(`  ${j.标签} @${j.时刻}  可引用单元 ${j.可引用单元}`)
  console.log(line)
  console.log('工单答复：')
  for (const order of report.工单答复) {
    console.log(`  ${order.id}【${order.状态}${order.未逾期 === false ? '·逾期' : ''}】${order.答复}`)
  }
  console.log(`状态端查收（不占窗口预算：${report.状态端查收.不占窗口预算 ? '是' : '否'}）：盒端仍持有原始块=${report.状态端查收.盒端仍持有原始块}`)
  console.log(line)
  const next = report.下一次研究申请
  console.log('下一次研究申请答复：')
  console.log('  可引用覆盖：')
  for (const c of next.可引用覆盖) {
    console.log(`    测线${c.测线} 块${c.块}  ${c.粒度}  保留误差${c.保留误差厘米}cm  锚于靶${c.基准.靶标}/时基${c.基准.时基}  时刻${c.时刻}`)
  }
  console.log('  不得引用：')
  for (const c of next.不得引用) console.log(`    测线${c.测线} 块${c.块}  ${c.原因.join('；')}`)
  console.log(`  冰裂变化：${next.冰裂变化.结论}——${next.冰裂变化.说明}`)
  console.log('  需等待：')
  for (const w of next.需等待) console.log(`    ${w.事项}：${w.需等待}`)
}
