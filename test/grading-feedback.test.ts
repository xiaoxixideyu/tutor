import { it } from 'node:test'
import assert from 'node:assert/strict'
import { parseGradeFeedback } from '../src/domain/feedback.ts'
import { activity, SKILL, scriptedTransport, systemFixture, toolReply } from './fixtures/tutor.ts'
import { FEEDBACK_SECTIONS } from './fixtures/markdown.ts'

it('结构化反馈拒绝缺失、错误类型和超长字段，不能把一段文字冒充结构', () => {
  for (const value of [
    '只有一个长段落',
    null,
    { ...FEEDBACK_SECTIONS, strengths: undefined },
    { ...FEEDBACK_SECTIONS, strengths: '优点' },
    { ...FEEDBACK_SECTIONS, improvements: {} },
    { ...FEEDBACK_SECTIONS, improvements: [{ title: '问题', reason: '原因' }] },
    { ...FEEDBACK_SECTIONS, summary: '长'.repeat(501) },
    { ...FEEDBACK_SECTIONS, summary: '概括\n逐项问题' },
    { ...FEEDBACK_SECTIONS, improvements: [{ ...FEEDBACK_SECTIONS.improvements[0]!, title: '多行\r标题' }] },
    { ...FEEDBACK_SECTIONS, nextStep: '' },
  ]) assert.throws(() => parseGradeFeedback(value))
  assert.deepEqual(parseGradeFeedback(FEEDBACK_SECTIONS), FEEDBACK_SECTIONS)
})

it('模型返回旧字符串时要求修正，再将完整结构和兼容正文一起保存', async (t) => {
  let calls = 0
  const fixture = systemFixture(t, scriptedTransport([
    toolReply('ask_learner', { question: '接下来要验证哪个问题？', reason: '等待学员选择' }),
  ], {
    grade: (request) => {
      calls++
      assert.match(request.messages[0].content!, /必须返回 feedbackSections 对象/)
      if (calls === 2) assert.match(request.messages.at(-1)!.content!, /输出结构不合法/)
      return {
        score: 0.25,
        ...(calls === 1 ? { feedback: '模型仍返回了一整段。' } : { feedbackSections: FEEDBACK_SECTIONS }),
        criteria: [{ id: 'addition-result', met: false, note: '需要进一步修正' }],
      }
    },
  }))
  const { system } = fixture
  system.service.create({ id: 'alpha', goal: '验证反馈生成与保存' })
  system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '显示验证' }, 'seed', 0)
  const content = activity()
  content.questions[0].type = 'open'
  system.service.presentActivity('alpha', content, 'present', 1, 'seed')
  const view = system.service.view('alpha')
  system.answer('alpha', {
    requestId: 'answer', activityId: view.active!.id, questionId: 'q1',
    contentHash: view.active!.contentHash, answer: '原始作答', expectedRevision: view.revision,
  })
  await system.wait('alpha')
  assert.equal(calls, 2)
  const evidence = system.repository.read('alpha').evidence.find((item) => item.kind === 'answer')!
  assert.equal(evidence.kind, 'answer')
  if (evidence.kind !== 'answer') return
  assert.deepEqual(evidence.grade.feedbackSections, FEEDBACK_SECTIONS)
  for (const item of FEEDBACK_SECTIONS.improvements) {
    assert.ok(evidence.grade.feedback.includes(item.title))
    assert.ok(evidence.grade.feedback.includes(item.reason))
    assert.ok(evidence.grade.feedback.includes(item.correction.replace(/\n/g, '\n   ')))
  }
  assert.ok(evidence.grade.feedback.includes(FEEDBACK_SECTIONS.nextStep))
  assert.deepEqual(system.repository.asset<any>('alpha', evidence.asset).grade.feedbackSections, FEEDBACK_SECTIONS)
  assert.deepEqual(system.events('alpha', -1).find((event) => event.type === 'answer_graded')!.data.grade, evidence.grade)
})

it('连续无效结构不会落为成绩，保留原始答案供恢复且只重试一次', async (t) => {
  let calls = 0
  const { system } = systemFixture(t, scriptedTransport([], {
    grade: () => {
      calls++
      return { score: 0.25, feedbackSections: { ...FEEDBACK_SECTIONS, improvements: [] },
        criteria: [{ id: 'addition-result', met: false, note: '未满足要求' }] }
    },
  }))
  system.service.create({ id: 'alpha', goal: '验证非法反馈不会提交' })
  system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '显示验证' }, 'seed', 0)
  const content = activity()
  content.questions[0].type = 'open'
  system.service.presentActivity('alpha', content, 'present', 1, 'seed')
  const view = system.service.view('alpha')
  system.answer('alpha', {
    requestId: 'answer', activityId: view.active!.id, questionId: 'q1',
    contentHash: view.active!.contentHash, answer: '保留这份答案', expectedRevision: view.revision,
  })
  await system.wait('alpha')
  const state = system.repository.read('alpha')
  assert.equal(calls, 2)
  assert.equal(state.tutorStatus, 'failed')
  assert.equal(state.evidence.filter((item) => item.kind === 'answer').length, 0)
  assert.equal(system.events('alpha', -1).some((event) => event.type === 'answer_graded'), false)
  assert.equal(system.repository.asset<{ answer: string }>('alpha', state.pendingAnswer!.asset).answer, '保留这份答案')
})

it('代码运行失败时结构化总体判断与成绩一致，并保留独立内容评阅', { skip: process.platform !== 'darwin' }, async (t) => {
  const { system } = systemFixture(t, scriptedTransport([]))
  system.service.create({ id: 'alpha', goal: '验证程序按输入输出执行' })
  system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '验证运行结果' }, 'seed', 0)
  const content = activity()
  Object.assign(content.questions[0], {
    type: 'code', language: 'javascript',
    prompt: '从标准输入读取两个整数，输出和。',
    answer: 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>console.log(s.trim().split(/\\s+/).map(Number).reduce((a,b)=>a+b,0)));',
    tests: [{ input: '2 3', output: '5' }, { input: '-1 1', output: '0' }],
  })
  system.service.presentActivity('alpha', content, 'present', 1, 'seed')
  const view = system.service.view('alpha')
  system.answer('alpha', {
    requestId: 'code', activityId: view.active!.id, questionId: 'q1',
    contentHash: view.active!.contentHash, answer: 'console.log(5)', expectedRevision: view.revision,
  })
  await system.wait('alpha')
  const evidence = system.repository.read('alpha').evidence.find((item) => item.kind === 'answer')!
  assert.equal(evidence.kind, 'answer')
  if (evidence.kind !== 'answer') return
  assert.equal(evidence.grade.correct, false)
  assert.equal(evidence.grade.execution!.passed, 1)
  assert.match(evidence.grade.feedbackSections!.summary, /未通过全部/)
  assert.equal(evidence.grade.feedbackSections!.strengths.length, 0)
  assert.match(evidence.grade.feedbackSections!.improvements[0].reason, /关键要求均满足/)
  assert.match(evidence.grade.feedback, /运行检查/)
})
