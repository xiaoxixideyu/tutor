import { it } from 'node:test'
import assert from 'node:assert/strict'
import { parseGradeFeedback } from '../src/domain/feedback.ts'
import { gradeObjective } from '../src/domain/evidence.ts'
import { parseJson } from '../src/capabilities/model-service.ts'
import { DomainError } from '../src/domain/model.ts'
import { activity, SKILL, scriptedTransport, systemFixture, toolReply } from './fixtures/tutor.ts'
import { FEEDBACK_SECTIONS } from './fixtures/markdown.ts'

it('评分回放关联原活动和原题，切换活动或只加载评分事件时也不会串题或下发参考答案', (t) => {
  const { system } = systemFixture(t, scriptedTransport([]))
  system.service.create({ id: 'alpha', goal: '掌握整数加法' })
  system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '明确目标' }, 'seed', 0)
  const content = activity()
  content.questions.push({ ...content.questions[0], id: 'q2', type: 'open', prompt: '解释如何计算 5+6。', answer: '先合并两个数量，得到 11。' })
  system.service.presentActivity('alpha', content, 'present', 1, 'seed')
  for (const [index, answer] of ['5', '合并两个数量'].entries()) {
    const view = system.service.view('alpha')
    system.service.beginAnswer('alpha', {
      requestId: 'answer-' + index, activityId: view.active!.id, questionId: content.questions[index].id,
      contentHash: view.active!.contentHash, answer,
    })
    system.service.commitAnswer('alpha', 'answer-' + index, {
      score: index === 0 ? 1 : 0.5, correct: index === 0, feedback: index === 0 ? '回答正确。' : '还需说明计算结果。',
      criteria: [{ id: 'addition-result', met: index === 0, note: '本题要求' }],
    })
  }
  // 新活动复用 q1 题号；反馈必须按活动和题号共同定位。
  system.service.presentActivity('alpha', activity('新活动的题目', '1234567', { title: '新的活动' }), 'next', system.repository.read('alpha').revision, 'next')
  const before = system.repository.read('alpha'),
    calls = system.usageLedger.read().length,
    grades = system.events('alpha', -1).filter((event) => event.type === 'answer_graded')
  assert.equal(grades.length, 2)
  for (const [index, event] of grades.entries()) {
    assert.equal(event.data.activityTitle, content.title)
    assert.equal(event.data.questionNumber, index + 1)
    assert.equal(event.data.totalQuestions, 2)
    const { answer: _answer, accept: _accept, tests: _tests, ...question } = content.questions[index]
    assert.deepEqual(event.data.question, question)
    assert.equal(event.data.answer, index === 0 ? '5' : '合并两个数量')
  }
  assert.equal((grades[0].data.grade as { score: number }).score, 1)
  assert.equal((grades[1].data.grade as { score: number }).score, 0.5)
  assert.deepEqual(system.events('alpha', grades[1].seq - 1).find((event) => event.type === 'answer_graded'), grades[1])
  assert.deepEqual(system.repository.read('alpha'), before)
  assert.equal(system.usageLedger.read().length, calls)
})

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

it('parseJson 支持嵌套代码围栏，并在畸形 JSON 时抛出 INVALID_MODEL_OUTPUT 以触发自动修复重试', async (t) => {
  const nested = {
    score: 0.5,
    feedbackSections: {
      summary: '核心逻辑需要修正。',
      strengths: [],
      improvements: [
        {
          title: '修正边界处理',
          reason: '未处理空输入。',
          correction: '使用如下示例：\n```go\npackage main\nfunc main() {}\n```',
        },
      ],
      nextStep: '补充空输入检查后重测。',
    },
    criteria: [{ id: 'addition-result', met: false, note: '缺少边界检查' }],
  }
  const wrapped = '```json\n' + JSON.stringify(nested, null, 2) + '\n```'
  assert.deepEqual(parseJson(wrapped), nested)
  assert.throws(() => parseJson('{ broken json }'), (error: unknown) => {
    return error instanceof DomainError && error.code === 'INVALID_MODEL_OUTPUT'
  })

  // 验证阅卷模型第一次返回畸形 JSON 时会触发重试而不是直接崩溃
  let calls = 0
  const { system } = systemFixture(t, async (request) => {
    if (request.messages[0]?.content?.includes('独立阅卷员')) {
      calls++
      return {
        finish: 'stop',
        text: calls === 1 ? '```json\n{ "score": 0.5, broken }\n```' : wrapped,
      }
    }
    if (request.messages[0]?.content?.includes('独立教学内容核查员')) {
      return { finish: 'stop', text: JSON.stringify({ scope: 'pass', correctness: 'pass', issues: [], arithmetic: [] }) }
    }
    return toolReply('ask_learner', { question: '下一步怎么改？', reason: '等待修正' })
  })
  system.service.create({ id: 'alpha', goal: '掌握边界处理' })
  system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '测试' }, 'seed', 0)
  const content = activity()
  content.questions[0].type = 'open'
  system.service.presentActivity('alpha', content, 'present', 1, 'seed')
  const view = system.service.view('alpha')
  system.answer('alpha', {
    requestId: 'nested-fence',
    activityId: view.active!.id,
    questionId: 'q1',
    contentHash: view.active!.contentHash,
    answer: '我的作答',
    expectedRevision: view.revision,
  })
  await system.wait('alpha')
  assert.equal(calls, 2)
  const evidence = system.repository.read('alpha').evidence.find((item) => item.kind === 'answer')
  assert.ok(evidence && evidence.kind === 'answer')
  assert.match(evidence.grade.feedbackSections!.improvements[0].correction, /```go/)
})

it('选择题判分接受与正确选项一致的字母加文本格式，拒绝自相矛盾的选项组合', () => {
  const q = activity('2+3=?', 'A').questions[0]
  q.type = 'choice'
  q.choices = ['5', '6', '7', '8']
  assert.equal(gradeObjective(q, 'A').correct, true)
  assert.equal(gradeObjective(q, 'A. 5').correct, true)
  assert.equal(gradeObjective(q, 'A) 5').correct, true)
  assert.equal(gradeObjective(q, 'A · 5').correct, true)
  assert.equal(gradeObjective(q, '5').correct, true)
  assert.equal(gradeObjective(q, 'A. 6').correct, false)
  assert.equal(gradeObjective(q, 'B. 5').correct, false)
})
