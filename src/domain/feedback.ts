import { domainAssert, type GradeFeedback } from './model.ts'
import { object, text } from './validation.ts'

export function parseGradeFeedback(value: unknown): GradeFeedback {
  const raw = object(value, '结构化评分反馈')
  const summary = text(raw.summary, '总体判断', 500)
  domainAssert(!/[\r\n]/.test(summary), 'INVALID_GRADE', '总体判断应为一个简短段落')
  domainAssert(Array.isArray(raw.strengths) && raw.strengths.length <= 8, 'INVALID_GRADE', '优点必须是最多 8 项的数组')
  domainAssert(Array.isArray(raw.improvements) && raw.improvements.length <= 12, 'INVALID_GRADE', '修正项必须是最多 12 项的数组')
  const sections = {
    summary,
    strengths: raw.strengths.map((value) => text(value, '优点', 1600)),
    improvements: raw.improvements.map((value) => {
      const item = object(value, '修正项')
      const title = text(item.title, '问题标题', 100)
      domainAssert(!/[\r\n]/.test(title), 'INVALID_GRADE', '问题标题必须是单行短标题')
      return {
        title,
        reason: text(item.reason, '问题原因', 2400),
        correction: text(item.correction, '修改建议', 3200),
      }
    }),
    nextStep: text(raw.nextStep, '下一步行动', 3200),
  }
  domainAssert(JSON.stringify(sections).length <= 20000, 'INVALID_GRADE', '评分反馈过长，请保留要点并精简重复解释')
  return sections
}

// CLI、agent 上下文和旧客户端仍能读取完整反馈；网页直接使用结构化字段。
export function feedbackMarkdown(sections: GradeFeedback): string {
  const indent = (value: string, spaces: number) => value.replace(/\n/g, '\n' + ' '.repeat(spaces))
  return [
    sections.summary,
    ...(sections.strengths.length
      ? ['### 做得好的地方', sections.strengths.map((item) => '- ' + indent(item, 2)).join('\n\n')]
      : []),
    ...(sections.improvements.length
      ? ['### 优先修正', sections.improvements.map((item, index) =>
          `${index + 1}. **${item.title}**\n\n   ${indent(item.reason, 3)}\n\n   建议：\n\n   ${indent(item.correction, 3)}`,
        ).join('\n\n')]
      : []),
    '### 下一步',
    sections.nextStep,
  ].join('\n\n')
}
