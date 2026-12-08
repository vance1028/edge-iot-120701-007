// 盒端独立账：存储世代、下行已发送范围、原始块保留状态。
// 关键约定：地面实际收到不等于盒端已回收同一原始块——回收只能由显式 reclaim 发生。
export class EdgeBoxBook {
  constructor() {
    this.generations = new Map() // 测线 -> 存储世代
    this.sent = [] // { window, block, bytes, timebase, phase, purpose, at }
    this.retained = new Map() // 块号 -> { values, generation, reclaimed }
    this.receipts = [] // 地面实收记录，仅登记，不触发回收
  }

  noteObserved(track, generation) {
    this.generations.set(track, generation)
  }

  noteSent({ window, block, bytes, timebase, phase, purpose, at }) {
    this.sent.push({ window, block, bytes, timebase, phase, purpose, at })
  }

  retain(block, values, generation) {
    if (!this.retained.has(block)) {
      this.retained.set(block, { values: [...values], generation, reclaimed: false })
    }
  }

  // 地面确认实收：登记即可，盒端保留状态不变。
  noteReceipt(track, block, bytes, at) {
    this.receipts.push({ track, block, bytes, at })
  }

  reclaim(block) {
    const entry = this.retained.get(block)
    if (entry) entry.reclaimed = true
    return entry
  }

  sentRanges(block) {
    return this.sent.filter(entry => block === undefined || entry.block === block)
  }

  readback() {
    return {
      generations: Object.fromEntries(this.generations),
      sent: this.sent.map(entry => ({ ...entry })),
      retained: [...this.retained.entries()].map(([block, entry]) => ({
        block,
        generation: entry.generation,
        samples: entry.values.length,
        reclaimed: entry.reclaimed,
      })),
      receipts: this.receipts.map(entry => ({ ...entry })),
      note: '地面实收不等于盒端已回收同一原始块',
    }
  }
}
