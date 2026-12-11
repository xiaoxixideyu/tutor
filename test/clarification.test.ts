import { it } from 'node:test'
import assert from 'node:assert/strict'
import { clarificationText, parseClarificationQuestions } from '../src/domain/clarification.ts'
import { CLARIFICATION_QUESTIONS } from './fixtures/clarification.ts'

it('澄清可以不提供选项，也可以混合单选、多选和文字问题', () => {
  assert.deepEqual(parseClarificationQuestions(undefined), [])
  assert.deepEqual(parseClarificationQuestions([]), [])
  assert.deepEqual(parseClarificationQuestions(CLARIFICATION_QUESTIONS), CLARIFICATION_QUESTIONS)
  assert.deepEqual(parseClarificationQuestions([{ id: 'context', prompt: '具体用途？' }]), [
    { id: 'context', prompt: '具体用途？', choices: [], multiple: false },
  ])
  const content = clarificationText('选好后统一提交。', CLARIFICATION_QUESTIONS)
  assert.match(content, /想重点学习哪些方向？（可多选）/)
  assert.match(content, /- Node.js/)
  assert.equal((content.match(/其他（自行填写）/g) ?? []).length, 3)
})

it('拒绝无效或重复问题和选项，避免无法区分回复或丢失内容', () => {
  const first = CLARIFICATION_QUESTIONS[0]
  for (const value of [
    null, {}, [first, first], Array(7).fill(first),
    [{ ...first, id: 'invalid id' }], [{ ...first, prompt: '' }],
    [{ ...first, choices: ['相同', '相同'] }], [{ ...first, choices: [''] }],
    [{ ...first, choices: Array.from({ length: 9 }, (_, index) => String(index)) }],
    [{ ...first, multiple: 'yes' }],
  ]) assert.throws(() => parseClarificationQuestions(value), { code: 'INVALID_INPUT' })
})
