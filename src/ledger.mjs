// 接收端台账：把观测、下行、实收、参考靶登进单元格，按版本给出判读。
// 规则（与任务约定一致，全部显式可审）：
//  - 粗网格每个单元都必须说明实际保留的误差（粗 40cm，边缘降采样批次边缘加倍，原始块 6cm）。
//  - 条纹缺口（实收 < 已发）与姿态变化只记为数据质量标记，绝不当冰移动。
//  - 不同批次可有不同基准（采用时基号）与边缘降采样方式（压缩档），逐单元记录。
//  - 参考靶可先于或晚于数据到达；按适用时基号匹配，与到达先后无关。
//  - 较早的粗判版本永久保留；追加原始块只产生新版本，不改写旧判读。
//  - 未证匹配的位置不得写成冰裂变化；本班次任何位置都不写冰裂变化（单锚点单时刻）。
export class Ledger {
  constructor(site) {
    this.gridErrorCm = site.gridErrorCm
    this.profiles = new Map(
      site.compressionProfiles.map(([id, decimation, edgeMode]) => [id, { id, decimation, edgeMode }]),
    )
    this.cells = new Map()
    this.targets = []
    this.judgments = []
    this.trackAttitude = new Map()
    this.trackCalibration = new Map()
  }

  cell(track, block) {
    const key = `${track}/${block}`
    if (!this.cells.has(key)) {
      this.cells.set(key, { track, block, observed: null, downlink: null, received: null, raw: null })
    }
    return this.cells.get(key)
  }

  apply(observation, context = {}) {
    const v = observation.values
    if (observation.kind === 'observed') {
      const cell = this.cell(v.track, v.block)
      cell.observed = {
        at: observation.shiftTime,
        elevationCm: v.elevationCm,
        attitude: v.attitude,
        profile: v.profile,
        generation: v.generation,
      }
      if (!this.trackAttitude.has(v.track)) this.trackAttitude.set(v.track, v.attitude)
    } else if (observation.kind === 'downlink') {
      const cell = this.cell(context.track ?? this.trackOfBlock(v.block), v.block)
      cell.downlink = {
        window: v.window,
        bytesSent: v.bytesSent,
        phase: v.phase,
        timebase: v.timebase,
        purpose: context.purpose ?? 'surface',
        at: observation.shiftTime,
      }
    } else if (observation.kind === 'received') {
      const cell = this.cell(v.track, v.block)
      cell.received = { bytes: v.bytesReceived, precision: v.precision, ack: v.ack, at: observation.shiftTime }
      if (context.purpose === 'calibration') {
        this.trackCalibration.set(v.track, { bytes: v.bytesReceived, at: observation.shiftTime })
      }
    } else if (observation.kind === 'target') {
      this.targets.push({
        targetId: v.targetId,
        x: v.x,
        y: v.y,
        timebase: v.timebase,
        valid: v.valid === 1,
        arrivedAt: observation.received,
        at: observation.shiftTime,
      })
    }
  }

  trackOfBlock(block) {
    for (const cell of this.cells.values()) {
      if (cell.block === block && cell.observed) return cell.track
    }
    return undefined
  }

  // 追加原始块：只能落在原时刻、原时基。参考靶若已偏移，补传也不能改锚到新基准。
  appendRaw(track, block, values, { at }) {
    const cell = this.cell(track, block)
    cell.raw = {
      values: [...values],
      receivedAt: at,
      epoch: cell.observed?.at ?? null,
      timebase: cell.downlink?.timebase ?? null,
    }
    return cell.raw
  }

  anchorFor(timebase) {
    // 适用时基号相同且有效的最新参考靶；与靶信息到达先后无关。
    let match = null
    for (const target of this.targets) {
      if (target.valid && target.timebase === timebase) match = target
    }
    return match
  }

  targetShift() {
    // 出现坐标不同的有效参考靶，即视为参考靶已偏移；跨基准对照一律未证。
    const valid = this.targets.filter(target => target.valid)
    for (let i = 1; i < valid.length; i += 1) {
      if (valid[i].x !== valid[0].x || valid[i].y !== valid[0].y) {
        return { shifted: true, from: valid[0], to: valid[i] }
      }
    }
    return { shifted: false }
  }

  analyzeCell(cell) {
    const reasons = []
    const profile = cell.observed ? this.profiles.get(cell.observed.profile) : null
    const surfaceBytes = cell.downlink && cell.downlink.purpose !== 'params' ? cell.downlink.bytesSent : 0
    const receivedBytes = cell.received && surfaceBytes > 0 ? cell.received.bytes : 0
    let reception = 'none'
    if (surfaceBytes > 0) reception = receivedBytes >= surfaceBytes ? 'complete' : 'partial'
    const missingBytes = reception === 'partial' ? surfaceBytes - receivedBytes : 0
    const stripeGap = reception === 'partial'
    const attitudeShift = cell.observed != null && cell.observed.attitude !== this.trackAttitude.get(cell.track)
    const anchor = cell.downlink ? this.anchorFor(cell.downlink.timebase) : null
    const matchVerified = anchor != null
    const granularity = cell.raw ? 'raw' : 'coarse'
    const edgeDownsampled = !cell.raw && profile?.edgeMode === 2
    const retainedErrorCm = cell.raw
      ? this.gridErrorCm.raw
      : this.gridErrorCm.coarse * (edgeDownsampled ? 2 : 1)
    if (reception !== 'complete') reasons.push(reception === 'partial' ? `条纹缺口：实收 ${receivedBytes}/${surfaceBytes} 字节` : '无有效下行')
    if (!matchVerified) reasons.push('无已验证参考靶匹配')
    const citable = reception === 'complete' && matchVerified
    return {
      track: cell.track,
      block: cell.block,
      granularity,
      retainedErrorCm,
      decimation: profile?.decimation ?? null,
      edgeDownsampled,
      reception,
      missingBytes,
      stripeGap,
      attitudeShift,
      anchor: anchor ? { targetId: anchor.targetId, timebase: anchor.timebase, x: anchor.x, y: anchor.y } : null,
      matchVerified,
      citable,
      epoch: cell.raw ? cell.raw.epoch : cell.observed?.at ?? null,
      reasons,
    }
  }

  analyze() {
    return [...this.cells.values()].map(cell => this.analyzeCell(cell))
  }

  // 冻结一版判读；旧版本永久保留，追加原始块只产生新版本。
  commitJudgment(label, at) {
    const judgment = Object.freeze({
      label,
      at,
      cells: Object.freeze(this.analyze().map(cell => Object.freeze(structuredClone(cell)))),
    })
    this.judgments.push(judgment)
    return judgment
  }

  // 冰移动/冰裂变化筛查：任一标记都是否决项；本班次无同锚点双时刻，结论恒为“无”。
  movementScreen(verdict) {
    const vetoes = []
    if (verdict.stripeGap) vetoes.push('条纹缺口不得当作冰移动')
    if (verdict.attitudeShift) vetoes.push('传感姿态变化不得当作冰移动')
    if (!verdict.matchVerified) vetoes.push('未证匹配的位置不得写成冰裂变化')
    vetoes.push('单一时刻，无同锚点对照时刻')
    return vetoes
  }
}
