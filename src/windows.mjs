// 通联窗与末窗字节预算。末窗只够二选一：
//  A 补传一块压缩原始片段（rawChunkBytes），落在原时刻；
//  B 发下一测线参数（nextTrackBytes）并实收低带宽校准摘要（calSummaryBytes）。
export class WindowBudget {
  constructor(total) {
    this.total = total
    this.spent = 0
    this.entries = []
  }

  spend(bytes, label) {
    if (this.spent + bytes > this.total) {
      throw new Error(`超出本窗预算：已用 ${this.spent}，拟再发 ${bytes}（${label}），总量 ${this.total}`)
    }
    this.spent += bytes
    this.entries.push({ label, bytes })
  }

  get remaining() {
    return this.total - this.spent
  }
}

export function finalWindowChoices(session) {
  return {
    A: {
      id: 'A',
      label: '补传一块压缩原始片段',
      bytes: session.rawChunkBytes,
      effect: '同一位置当班证据更细；若参考靶已偏移，补传只能落在原时刻',
    },
    B: {
      id: 'B',
      label: '发送下一测线参数并实收校准摘要',
      bytes: session.nextTrackBytes + session.calSummaryBytes,
      parts: { params: session.nextTrackBytes, calSummary: session.calSummaryBytes },
      effect: '下一轮可得新的可用测线，但不能替上一轮补历史',
    },
  }
}

export function windowIndexOf(slots, t) {
  return slots.findIndex(([open, close]) => t >= open && t <= close)
}
