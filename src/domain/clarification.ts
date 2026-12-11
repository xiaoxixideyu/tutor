import { domainAssert, type ClarificationQuestion } from './model.ts'
import { id, object, text } from './validation.ts'

export function parseClarificationQuestions(value: unknown): ClarificationQuestion[] {
  if (value === undefined) return []
  domainAssert(Array.isArray(value) && value.length <= 6, 'INVALID_INPUT', '澄清问题最多六项')
  const questions = value.map((value) => {
    const raw = object(value, '澄清问题')
    const choices = raw.choices ?? []
    domainAssert(Array.isArray(choices) && choices.length <= 8, 'INVALID_INPUT', '每个澄清问题最多八个选项')
    const parsed = choices.map((choice) => text(choice, '澄清选项', 200))
    domainAssert(new Set(parsed).size === parsed.length, 'INVALID_INPUT', '澄清选项不能重复')
    domainAssert(raw.multiple === undefined || typeof raw.multiple === 'boolean', 'INVALID_INPUT', '多选设置必须是布尔值')
    return {
      id: id(raw.id, '澄清问题标识'),
      prompt: text(raw.prompt, '澄清问题', 600),
      choices: parsed,
      multiple: raw.multiple === true && parsed.length > 0,
    }
  })
  domainAssert(new Set(questions.map((question) => question.id)).size === questions.length, 'INVALID_INPUT', '澄清问题标识不能重复')
  return questions
}

// 内容核对与命令行都包含真实问题和选项，不能只核对引导语。
export function clarificationText(message: string, questions: ClarificationQuestion[]): string {
  return [message, ...questions.map((question, index) => [
    `${index + 1}. ${question.prompt}${question.multiple ? '（可多选）' : ''}`,
    ...question.choices.map((choice) => '- ' + choice),
    ...(question.choices.length ? ['- 其他（自行填写）'] : []),
  ].join('\n'))].join('\n\n')
}
