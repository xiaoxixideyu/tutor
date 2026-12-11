import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { acquireCourseLock, CourseBusyError, type CourseLock } from '../core/course-lock.ts'
import { DomainError, type ModelUsageEntry } from '../domain/model.ts'

export interface UsageRecord extends ModelUsageEntry {
  courseId: string
  day: string
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function acquireUsageLock(directory: string): CourseLock {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return acquireCourseLock(directory, 'model-usage')
    } catch (error) {
      if (!(error instanceof CourseBusyError) || attempt === 9) throw error
      Atomics.wait(SLEEP_BUFFER, 0, 0, 20)
    }
  }
  throw new CourseBusyError('model-usage')
}

export class UsageLedger {
  readonly file: string
  constructor(directory: string) {
    this.file = path.join(path.resolve(directory), 'model-usage.json')
  }
  read(): UsageRecord[] {
    if (!fs.existsSync(this.file)) return []
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!Array.isArray(value)) throw new Error('invalid')
      return value
    } catch {
      throw new DomainError('USAGE_UNAVAILABLE', '用量记录无法读取，已停止新的模型请求', 503)
    }
  }
  record(record: UsageRecord): void {
    const lock = acquireUsageLock(path.dirname(this.file))
    let temporary = ''
    let fd: number | undefined
    try {
      const entries = this.read()
      const existing = entries.findIndex((item) => item.id === record.id)
      if (existing >= 0) entries[existing] = record
      else entries.push(record)
      temporary = this.file + '.' + randomUUID() + '.tmp'
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      fd = fs.openSync(temporary, 'wx', 0o600)
      fs.writeFileSync(fd, JSON.stringify(entries.slice(-10000)))
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      fs.renameSync(temporary, this.file)
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
      if (temporary)
        try {
          fs.unlinkSync(temporary)
        } catch {
          /* 已原子替换或未创建 */
        }
      lock.release()
    }
  }
  daily(day: string) {
    const entries = this.read().filter((item) => item.day === day)
    return {
      requests: entries.length,
      estimatedCost: entries.reduce((sum, item) => sum + item.estimatedCost, 0),
      unknown: entries.filter((item) => item.unknown).length,
    }
  }
}
