import { readFile } from 'node:fs/promises'
import { Bench } from './bench.mjs'
import { EdgeBoxBook } from './edgebox.mjs'
import { Ledger } from './ledger.mjs'
import { ingest, toDeviceClock } from './protocol.mjs'
import { WindowBudget, finalWindowChoices } from './windows.mjs'

// 班次编排：接入交班记录 → 保留历次判读 → 末窗实办选择（向合成边缘盒发真正指令）
// → 状态端免费查收 → 对下一次研究申请给出可引用覆盖与需等待时段。
//
// 交班记录中末窗（最后一个通联窗）内的非转发事件是上一班的选择结果，本班不重放；
// 本班的末窗动作以现场真实指令为准。转发件（relay）只是旧记录的迟到副本，去重丢弃。
export async function runShift({ choice, inventory = 'data/site.json', workday = 'data/workday.json', samples = 'data/samples.json', bench = null }) {
  const site = JSON.parse(await readFile(inventory, 'utf8'))
  const day = JSON.parse(await readFile(workday, 'utf8'))
  const sampleStore = JSON.parse(await readFile(samples, 'utf8'))
  const { session } = site.site
  const slots = session.slots
  const [finalOpen, finalClose] = slots[slots.length - 1]
  const choices = finalWindowChoices(session)
  if (!choices[choice]) {
    throw new Error(`末窗只能二选一：A（${choices.A.bytes} 字节）或 B（${choices.B.bytes} 字节），预算 ${session.lastWindowBudget} 字节`)
  }

  const specs = new Map(site.devices.map(device => [device.name, device]))
  // 重放范围：末窗前的历史 + 任何时刻到达的转发件；末窗内的非转发事件是上一班的选择结果，不重放。
  const replayable = day.events.filter(event => event.received < finalOpen || event.relay)
  const ledger = new Ledger(site.site)
  const edgebox = new EdgeBoxBook()
  const log = []

  // —— 第一阶段：接入末窗之前的交班记录，按通联窗边界冻结判读版本 ——
  const firstClose = slots[0][1]
  const secondClose = slots[1][1]
  // 去重跨越历史与迟到转发件：同一 设备/重启号/序号 只入一次账。
  const { observations: all, duplicates, clockFlags } = ingest(replayable, specs)
  const observations = all.filter(o => o.received < finalOpen)
  const lateObservations = all.filter(o => o.received >= finalOpen)
  const applyObservation = observation => {
    ledger.apply(observation, downlinkContext(observation, session))
    const v = observation.values
    if (observation.kind === 'observed') edgebox.noteObserved(v.track, v.generation)
    if (observation.kind === 'downlink') {
      edgebox.noteSent({
        window: v.window, block: v.block, bytes: v.bytesSent, timebase: v.timebase,
        phase: v.phase, purpose: downlinkContext(observation, session).purpose, at: observation.shiftTime,
      })
    }
    if (observation.kind === 'received') edgebox.noteReceipt(v.track, v.block, v.bytesReceived, observation.shiftTime)
  }
  for (const observation of observations.filter(o => o.reference <= firstClose)) applyObservation(observation)
  ledger.commitJudgment('首次通联后粗判（窗1）', Math.max(...observations.filter(o => o.reference <= firstClose).map(o => o.received)))
  for (const observation of observations.filter(o => o.reference > firstClose && o.reference <= secondClose)) applyObservation(observation)
  ledger.commitJudgment('窗2后（块8缺口在册）', Math.max(...observations.filter(o => o.reference > firstClose && o.reference <= secondClose).map(o => o.received)))
  for (const observation of observations.filter(o => o.reference > secondClose)) applyObservation(observation)

  // 盒端留存的独立区域已压缩短块（samples.json），按观测记录对应世代入账。
  const generationOfBlock = new Map()
  for (const observation of observations) {
    if (observation.kind === 'observed') generationOfBlock.set(observation.values.block, observation.values.generation)
  }
  for (const block of sampleStore.blocks) edgebox.retain(block.block, block.values, generationOfBlock.get(block.block))

  // —— 第二阶段：台架联机，开机回读与交班记录首条互核 ——
  const ownBench = bench == null
  const rig = bench ?? await Bench.up(inventory)
  try {
    const crossCheck = []
    for (const device of site.devices) {
      const reply = await rig.read(device.name)
      const first = day.events.find(event => event.device === device.name)
      crossCheck.push({
        device: device.name,
        boot: reply.boot,
        matchesRecord: JSON.stringify(reply.values) === JSON.stringify(first?.values),
      })
    }

    // 盒端留存块 8 原始片段（状态端可读回，不占窗口预算）。
    const block8 = sampleStore.blocks.find(block => block.block === 8)
    const observerSpec = specs.get('observer')
    await rig.sample('observer', toDeviceClock(29, observerSpec.offset), [71, 8, 516, 1, 2, 4], block8.values)

    // —— 第三阶段：末窗实办选择，发真正指令，预算硬约束 ——
    const budget = new WindowBudget(session.lastWindowBudget)
    const radioSpec = specs.get('radio')
    const stationSpec = specs.get('station')
    const ackNext = Math.max(...day.events.filter(e => e.device === 'station').map(e => e.values[4])) + 1
    const executed = []
    if (choice === 'A') {
      // 补传块 8 压缩原始片段：采用原时基 11，只能落在原时刻。
      await rig.config('radio', toDeviceClock(finalOpen + 1, radioSpec.offset), [slots.length, 8, session.rawChunkBytes, 2, 11])
      budget.spend(session.rawChunkBytes, '补传块8压缩原始片段')
      edgebox.noteSent({ window: slots.length, block: 8, bytes: session.rawChunkBytes, timebase: 11, phase: 2, purpose: 'raw', at: finalOpen + 1 })
      ledger.apply(synthetic('radio', finalOpen + 1, [slots.length, 8, session.rawChunkBytes, 2, 11], specs), { purpose: 'raw' })
      const receipt = await rig.sample('station', toDeviceClock(finalOpen + 7, stationSpec.offset), [71, 8, session.rawChunkBytes, 2, ackNext], block8.values)
      ledger.apply(synthetic('station', finalOpen + 7, [71, 8, session.rawChunkBytes, 2, ackNext], specs), { purpose: 'raw' })
      ledger.appendRaw(71, 8, block8.values, { at: finalOpen + 7 })
      edgebox.noteReceipt(71, 8, session.rawChunkBytes, finalOpen + 7)
      executed.push({ at: finalOpen + 1, command: 'radio 补传块8（91 字节，时基 11，落原时刻）' }, { at: finalOpen + 7, command: `station 实收 ${receipt.values[2]} 字节原始片段` })
    } else {
      // 发下一测线参数并实收低带宽校准摘要。
      await rig.config('radio', toDeviceClock(finalOpen + 1, radioSpec.offset), [slots.length, 9, session.nextTrackBytes, 1, 12])
      budget.spend(session.nextTrackBytes, '下一测线参数（测线72）')
      edgebox.noteSent({ window: slots.length, block: 9, bytes: session.nextTrackBytes, timebase: 12, phase: 1, purpose: 'params', at: finalOpen + 1 })
      ledger.apply(synthetic('radio', finalOpen + 1, [slots.length, 9, session.nextTrackBytes, 1, 12], specs), { purpose: 'params', track: 72 })
      const receipt = await rig.sample('station', toDeviceClock(finalOpen + 7, stationSpec.offset), [72, 9, session.calSummaryBytes, 1, ackNext])
      budget.spend(session.calSummaryBytes, '实收校准摘要（测线72）')
      ledger.apply(synthetic('station', finalOpen + 7, [72, 9, session.calSummaryBytes, 1, ackNext], specs), { purpose: 'calibration' })
      edgebox.noteReceipt(72, 9, session.calSummaryBytes, finalOpen + 7)
      executed.push({ at: finalOpen + 1, command: 'radio 发测线72参数（36 字节，时基 12）' }, { at: finalOpen + 7, command: `station 实收校准摘要 ${receipt.values[2]} 字节` })
    }

    // 迟到的转发件已在统一接入中去重；此处入账窗内才首次到达的记录（本班次资料中没有）。
    for (const observation of lateObservations) applyObservation(observation)

    // —— 第四阶段：状态端免费查收（later-read 工单），不占本窗预算 ——
    const beforeRead = budget.remaining
    const radioRead = await rig.read('radio')
    const observerRead = await rig.read('observer')
    const stationRead = await rig.read('station')
    const statusFree = budget.remaining === beforeRead
    const retainedOnBox = Array.isArray(observerRead.samples) && observerRead.samples.length > 0

    const finalJudgment = ledger.commitJudgment(`末窗后（选择${choice}）`, finalClose)

    // —— 工单答复 ——
    const orders = answerOrders({ day, ledger, edgebox, choice, finalJudgment, finalOpen, finalClose, retainedOnBox })

    const shift = ledger.targetShift()
    const report = {
      choice: { ...choices[choice], 预算: { 总量: budget.total, 已用: budget.spent, 剩余: budget.remaining, 明细: budget.entries } },
      开机互核: crossCheck,
      设备钟核对: clockFlags.length === 0 ? '全部在场地表误差内' : clockFlags,
      转发去重: duplicates,
      末窗执行: executed,
      判读版本: ledger.judgments.map(j => ({ 标签: j.label, 时刻: j.at, 可引用单元: j.cells.filter(c => c.citable).length })),
      工单答复: orders,
      状态端查收: {
        不占窗口预算: statusFree,
        radio末态: radioRead.values,
        station末态: stationRead.values,
        盒端仍持有原始块: retainedOnBox,
      },
      盒端回读: edgebox.readback(),
      下一次研究申请: nextApplication({ ledger, edgebox, finalJudgment, choice, shift, finalClose }),
    }
    return { report, ledger, edgebox, budget, log }
  } finally {
    if (ownBench) await rig.stop()
  }
}

// 历史下行记录的用途推断：补传（phase 2）为原始片段；字节数等于下一测线参数档为参数；其余为地表数据。
function downlinkContext(observation, session) {
  if (observation.kind !== 'downlink') return {}
  if (observation.values.phase === 2) return { purpose: 'raw' }
  if (observation.values.bytesSent === session.nextTrackBytes) return { purpose: 'params' }
  return { purpose: 'surface' }
}

// 现场指令产生的记录与交班记录同构，走同一解码入口入账。
function synthetic(device, shiftTime, values, specs) {
  const spec = specs.get(device)
  return {
    kind: { observer: 'observed', radio: 'downlink', target: 'target', station: 'received' }[device],
    device,
    reference: shiftTime,
    received: shiftTime,
    shiftTime,
    clockOk: true,
    relay: false,
    values: Object.fromEntries(values.map((value, index) => [FIELD_ORDER[device][index], value])),
    clock: toDeviceClock(shiftTime, spec.offset),
  }
}

const FIELD_ORDER = {
  observer: ['track', 'block', 'elevationCm', 'attitude', 'profile', 'generation'],
  radio: ['window', 'block', 'bytesSent', 'phase', 'timebase'],
  target: ['targetId', 'x', 'y', 'timebase', 'valid'],
  station: ['track', 'block', 'bytesReceived', 'precision', 'ack'],
}

function answerOrders({ day, ledger, edgebox, choice, finalJudgment, finalOpen, finalClose, retainedOnBox }) {
  const v1 = ledger.judgments[0]
  const cellOf = (judgment, track, block) => judgment.cells.find(c => c.track === track && c.block === block)
  return day.orders.map(order => {
    if (order.id === 'coarse-71') {
      const cells = v1.cells.filter(c => c.track === order.track && c.citable)
      return {
        id: order.id,
        状态: '已答复',
        时刻: v1.at,
        未逾期: v1.at <= order.latest,
        答复: `首次通联后粗判：${cells.map(c => `块${c.block} 粗网格 保留误差${c.retainedErrorCm}cm 锚于靶${c.anchor.targetId}/时基${c.anchor.timebase} 时刻${c.epoch}`).join('；')}`,
      }
    }
    if (order.id === 'detail') {
      const cell = cellOf(finalJudgment, order.track, order.block)
      if (choice === 'A' && cell.citable) {
        return {
          id: order.id,
          状态: '已答复',
          时刻: finalOpen + 7,
          未逾期: finalOpen + 7 <= order.latest,
          答复: `块${order.block} 已补原始块：保留误差${cell.retainedErrorCm}cm，落原时刻${cell.epoch}（时基${cell.anchor.timebase}）；参考靶已偏移，不得写作冰裂变化`,
        }
      }
      const generation = edgebox.generations.get(order.track)
      return {
        id: order.id,
        状态: '需等待',
        未逾期: false,
        答复: `块${order.block} 原始块本窗未补（${cell.reasons.join('；')}）；盒端仍保留（世代${generation}，未回收），需下一通联窗补传 91 字节；本班次窗口止于 ${finalClose}，下一窗未排定`,
      }
    }
    if (order.id === 'next-track') {
      if (choice === 'B') {
        return {
          id: order.id,
          状态: '已答复',
          时刻: finalOpen + 7,
          未逾期: true,
          答复: `测线${order.track} 参数已发（36 字节，时基 12），校准摘要已实收（54 字节）；下一轮可得新的可用测线`,
        }
      }
      return {
        id: order.id,
        状态: '需等待',
        未逾期: false,
        答复: `测线${order.track} 参数与校准摘要共需 90 字节，本窗已用于补传；需等下一通联窗（本班次窗口止于 ${finalClose}）`,
      }
    }
    // later-read：状态端免费查收，任何选择下都可答复。
    const generation = edgebox.generations.get(order.track)
    return {
      id: order.id,
      状态: '已答复',
      时刻: order.at,
      未逾期: true,
      答复: `块${order.block} 盒端回读：世代${generation}，已发范围 ${JSON.stringify(edgebox.sentRanges(order.block).map(s => [s.window, s.bytes]))}，原始块${retainedOnBox ? '仍保留' : '不在状态端'}，未回收；地面实收不等于盒端已回收`,
    }
  })
}

function nextApplication({ ledger, edgebox, finalJudgment, choice, shift, finalClose }) {
  const citable = finalJudgment.cells.filter(c => c.citable)
  const notCitable = finalJudgment.cells.filter(c => !c.citable)
  const waiting = []
  if (choice === 'A') {
    waiting.push({ 事项: '测线 72 可用判读', 需等待: `下一通联窗（参数+校准摘要共 90 字节）；本班次窗口止于 ${finalClose}，下一窗未排定` })
  } else {
    waiting.push({ 事项: '测线 71 块 8 原始片段', 需等待: `盒端仍保留（世代${edgebox.generations.get(71)}，未回收），需下一通联窗补传 91 字节；本班次窗口止于 ${finalClose}，下一窗未排定` })
  }
  waiting.push({ 事项: '任何冰裂变化判读', 需等待: '需同一锚点的第二个观测时刻；本班次各单元均为单时刻' })
  return {
    可引用覆盖: citable.map(c => ({
      测线: c.track,
      块: c.block,
      粒度: c.granularity === 'raw' ? '原始块' : '粗网格',
      保留误差厘米: c.retainedErrorCm,
      基准: { 靶标: c.anchor.targetId, 时基: c.anchor.timebase },
      时刻: c.epoch,
    })),
    不得引用: notCitable.map(c => ({ 测线: c.track, 块: c.block, 原因: c.reasons })),
    冰裂变化: {
      结论: '无',
      说明: `本班次任何位置均未写作冰裂变化；${shift.shifted ? `参考靶已偏移（靶${shift.from.targetId}→靶${shift.to.targetId}），跨基准对照未证；` : ''}条纹缺口与姿态变化只作数据质量标记`,
    },
    需等待: waiting,
  }
}
