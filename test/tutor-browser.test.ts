import { it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { TutorSystem } from '../src/application/tutor-system.ts'
import { createTutorServer } from '../src/server/http.ts'
import {
  activity,
  SKILL,
  scriptedTransport,
  systemFixture,
  toolReply,
  submit,
  ROOT,
} from './fixtures/tutor.ts'
import { browser, hasChrome } from './fixtures/browser.ts'
import { judgmentFetch, noulReply } from './fixtures/judgment.ts'
import {
  ESCAPED_LESSON,
  FEEDBACK_SECTIONS,
  LEGACY_CHINESE_FEEDBACK,
  LEGACY_FEEDBACK,
} from './fixtures/markdown.ts'

function longHistory(system: ReturnType<typeof systemFixture>['system']) {
  for (let index = 0; index < 18; index++)
    system.service.message(
      'alpha',
      '此前的讨论 ' +
        (index + 1) +
        '\n\n' +
        '我们已经讨论过这个例子，接下来根据你的回答继续调整学习安排。'.repeat(8),
      'history-' + index,
      'history',
      system.repository.read('alpha').revision,
      '前期讨论',
    )
}

async function interactionApp(t: TestContext, actions: ReturnType<typeof toolReply>[], content = activity()) {
  const fixture = systemFixture(t, scriptedTransport(actions))
  const options = { ...fixture.options, today: () => '2026-11-24' }
  const app = createTutorServer(options)
  app.system.service.create({ id: 'alpha', goal: '掌握整数加法' })
  app.system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '近期目标' }, 'seed', 0)
  app.system.service.presentActivity('alpha', content, 'present', 1, 'seed')
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  return { app, options, base: 'http://127.0.0.1:' + (app.server.address() as { port: number }).port }
}

it('有题时仅保留一个作答区，反馈作为次级操作且返回后草稿不丢', { skip: !hasChrome }, async (t) => {
  const content = activity()
  content.questions[0].type = 'open'
  const { app, base } = await interactionApp(t, [], content)
  const page = await browser(t, base + '/app.html#/course/alpha')
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await page.wait('!!document.querySelector("#answer-form")')
  assert.equal(await page.evaluate('document.querySelectorAll(".interaction-surface textarea").length'), 1)
  assert.equal(await page.evaluate('!!document.querySelector("#feedback-input")'), false)
  assert.equal(await page.evaluate('document.querySelector(".learning-tools").open'), false)
  await page.evaluate(
    'document.querySelector(".answer-box").value="进行中的答案";document.querySelector(".answer-box").dispatchEvent(new Event("input"));document.querySelector(".learning-tools").open=true;document.querySelector("[data-open-feedback]").click()',
  )
  await page.wait('!!document.querySelector("#feedback-input")')
  assert.equal(await page.evaluate('!!document.querySelector("#answer-form")'), false)
  assert.equal(await page.evaluate('document.querySelectorAll(".interaction-surface textarea").length'), 1)
  await page.evaluate('document.querySelector(".cancel-feedback").click()')
  await page.wait('document.querySelector(".answer-box")?.value === "进行中的答案"')
  await page.evaluate(
    'document.querySelector(".answer-box").value="补全后的答案";document.querySelector(".answer-box").dispatchEvent(new Event("input"))',
  )
  await page.wait(
    '(async()=>{const r=await fetch("/api/courses/alpha").then(r=>r.json());return r.course.active.draft.text==="补全后的答案"})()',
  )
  await page.evaluate('document.querySelector("#refresh-study").click()')
  await page.wait('document.querySelector(".answer-box")?.value === "补全后的答案"')
  assert.equal(await page.evaluate('!!document.querySelector("#feedback-input")'), false)
  fs.mkdirSync(path.join(ROOT, 'data/evals/ui'), { recursive: true })
  await page.screenshot(path.join(ROOT, 'data/evals/ui/single-interaction-answer.png'), false)
  assert.equal(app.system.usageLedger.read().length, 0)
})

it('导师中途澄清时只有回复入口，回复后才回到同一道题', { skip: !hasChrome }, async (t) => {
  const { app, base } = await interactionApp(t, [
    toolReply('ask_learner', { question: '你想用加法解决什么问题？', reason: '澄清目标用途' }),
    toolReply('continue_activity', { reason: '用途已明确，继续原题' }),
  ])
  app.system.start('alpha', { requestId: 'clarify' })
  await app.system.wait('alpha')
  const page = await browser(t, base + '/app.html#/course/alpha')
  await page.wait('!!document.querySelector("#feedback-input")')
  assert.equal(
    await page.evaluate('[...document.querySelectorAll(".timeline .message .prose")].filter(node=>node.textContent==="你想用加法解决什么问题？").length'),
    1,
  )
  assert.equal(await page.evaluate('!!document.querySelector(".reply-card .question-prompt")'), false)
  assert.equal(await page.evaluate('document.querySelector(".reply-context-note").textContent'), '请直接回复上方导师消息。')
  assert.equal(await page.evaluate('!!document.querySelector("#answer-form")'), false)
  assert.equal(await page.evaluate('document.querySelectorAll(".interaction-surface textarea").length'), 1)
  await page.evaluate(
    'document.querySelector("#feedback-input").value="购物计算";document.querySelector("#feedback-input").dispatchEvent(new Event("input"));document.querySelector(".reply-card").requestSubmit()',
  )
  await page.wait(
    '!!document.querySelector("#answer-form") && !document.querySelector(".submit-answer").disabled',
  )
  assert.equal(await page.evaluate('!!document.querySelector("#feedback-input")'), false)
  assert.equal(app.system.service.view('alpha').active!.question!.id, 'q1')
})

it('只读讲解只有继续操作，本次结束只显示完成操作', { skip: !hasChrome }, async (t) => {
  const explanation = activity('', '', { kind: 'explanation', questions: [] })
  const { app, base } = await interactionApp(
    t,
    [
      toolReply('finish_session', {
        outcome: 'time_up',
        reason: '今天的学习到这里',
        nextLabel: '无提示练习',
        nextIntent: 'assess',
        nextDate: '2026-11-26',
      }),
    ],
    explanation,
  )
  const page = await browser(t, base + '/app.html#/course/alpha')
  await page.wait('!!document.querySelector(".completed-card button")')
  assert.equal(await page.evaluate('document.querySelectorAll(".interaction-surface textarea").length'), 0)
  assert.match(
    await page.evaluate<string>('document.querySelector(".completed-card button").textContent'),
    /继续/,
  )
  await page.evaluate('document.querySelector(".completed-card button").click()')
  await page.wait('document.querySelector(".completed-card button")?.textContent === "返回首页"')
  assert.equal(await page.evaluate('document.querySelectorAll(".interaction-surface textarea").length'), 0)
  assert.equal(
    await page.evaluate('document.querySelectorAll(".interaction-surface button.primary").length'),
    1,
  )
  fs.mkdirSync(path.join(ROOT, 'data/evals/ui'), { recursive: true })
  await page.screenshot(path.join(ROOT, 'data/evals/ui/single-interaction-complete.png'), false)
  const calls = app.system.usageLedger.read().length
  await page.evaluate('document.querySelector(".completed-card button").click()')
  await page.wait('location.hash === "#/"')
  assert.equal(app.system.usageLedger.read().length, calls)
})

it(
  '本次结束而目标未验证时，首页、列表和详情显示同一状态，查看不开始新学习',
  { skip: !hasChrome },
  async (t) => {
    const { app, base } = await interactionApp(t, [
      toolReply('finish_session', {
        outcome: 'time_up',
        reason: '今天的时间已用完',
        nextLabel: '无提示练习',
        nextIntent: 'assess',
        nextDate: '2026-11-26',
      }),
    ])
    app.system.start('alpha', { requestId: 'finish', message: '今天先到这里' })
    await app.system.wait('alpha')
    assert.equal(app.system.service.view('alpha').goalSupported, false)
    const before = app.system.repository.read('alpha')
    const used = app.system.usageLedger.read().length
    const page = await browser(t, base + '/app.html')
    await page.command('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await page.wait('document.querySelector(".course-card .badge")?.textContent === "本次已结束"')
    assert.equal(await page.evaluate('document.querySelector(".course-entry").textContent'), '查看本次 →')
    assert.equal(await page.evaluate('document.querySelector("#course-nav small").textContent'), '本次已结束')
    assert.equal(
      await page.evaluate('document.querySelector(".course-card .progress-supported").textContent'),
      '已独立达标 0 项',
    )
    assert.equal(await page.evaluate('!!document.querySelector(".course-progress")'), false)
    fs.mkdirSync(path.join(ROOT, 'data/evals/ui'), { recursive: true })
    await page.screenshot(path.join(ROOT, 'data/evals/ui/course-summary-complete.png'))
    await page.evaluate('document.querySelector("[data-nav=courses]").click()')
    await page.wait(
      'document.getElementById("page-title").textContent === "我的课程" && !!document.querySelector(".course-card")',
    )
    assert.equal(
      await page.evaluate('document.querySelector(".course-card .badge").textContent'),
      '本次已结束',
    )
    assert.equal(await page.evaluate('document.querySelector(".course-entry").textContent'), '查看本次 →')
    await page.evaluate('document.querySelector(".course-card").click()')
    await page.wait('document.querySelector(".completed-card button")?.textContent === "返回首页"')
    assert.equal(
      await page.evaluate('document.querySelector(".completed-card h3").textContent'),
      '本次学习已结束',
    )
    assert.equal(await page.evaluate('document.querySelectorAll(".interaction-surface textarea").length'), 0)
    await page.screenshot(path.join(ROOT, 'data/evals/ui/course-summary-detail-complete.png'))
    await page.evaluate('document.querySelector(".completed-card button").click()')
    await page.wait(
      'location.hash === "#/" && document.querySelector(".course-card .badge")?.textContent === "本次已结束"',
    )
    assert.equal(app.system.usageLedger.read().length, used)
    assert.deepEqual(app.system.repository.read('alpha'), before)
  },
)

it(
  '已打开的首页自动跟随其他入口从作答到回复再到结束，摘要刷新不调用模型',
  { skip: !hasChrome },
  async (t) => {
    const { app, base, options } = await interactionApp(t, [
      toolReply('ask_learner', { question: '你想在哪个场景应用加法？', reason: '澄清用途' }),
      toolReply('finish_session', {
        outcome: 'time_up',
        reason: '本次到这里，下次独立检验',
        nextLabel: '购物计算',
        nextIntent: 'assess',
        nextDate: '2026-11-26',
      }),
    ])
    const peer = new TutorSystem(options)
    t.after(() => peer.close())
    const page = await browser(t, base + '/app.html')
    await page.wait('document.querySelector(".course-card .badge")?.textContent === "等待作答"')
    assert.equal(await page.evaluate('document.querySelector(".course-entry").textContent'), '去作答 →')
    submit(peer.service, 'alpha')
    peer.start('alpha', { requestId: 'peer-clarify', message: '请先了解我的用途' })
    await peer.wait('alpha')
    assert.equal(peer.service.view('alpha').interaction.kind, 'reply')
    const reply = peer.repository.read('alpha')
    const used = peer.usageLedger.read().length
    await page.wait('document.querySelector(".course-card .badge")?.textContent === "等待回复"', 9000)
    assert.equal(await page.evaluate('document.querySelector(".course-entry").textContent'), '去回复 →')
    assert.equal(await page.evaluate('document.querySelector("#course-nav small").textContent'), '等待回复')
    assert.equal(
      await page.evaluate('document.querySelector(".learning-effort").textContent'),
      '累计完成 1 次作答',
    )
    assert.equal(
      await page.evaluate('document.querySelector(".progress-developing").textContent'),
      '1 项能力正在提升',
    )
    assert.equal(peer.usageLedger.read().length, used)
    assert.deepEqual(peer.repository.read('alpha'), reply)
    peer.start('alpha', { requestId: 'peer-finish', message: '今天先结束，下次练购物计算' })
    await peer.wait('alpha')
    assert.equal(peer.service.view('alpha').interaction.kind, 'complete')
    const ended = peer.repository.read('alpha')
    const after = peer.usageLedger.read().length
    await page.wait('document.querySelector(".course-card .badge")?.textContent === "本次已结束"', 9000)
    assert.equal(await page.evaluate('document.querySelector(".course-entry").textContent'), '查看本次 →')
    assert.equal(await page.evaluate('document.querySelector("#course-nav small").textContent'), '本次已结束')
    assert.equal(peer.usageLedger.read().length, after)
    assert.deepEqual(peer.repository.read('alpha'), ended)
    assert.equal(app.system.activeJobs().length, 0)
  },
)

it('练习成果与独立达标分别展示，能力评估更新保留展开内容和当前回复', { skip: !hasChrome }, async (t) => {
  const { app, base } = await interactionApp(
    t,
    [toolReply('ask_learner', { question: '下次想用哪类应用任务验证？', reason: '等待学员反馈' })],
    activity('2+3=?', '5', { kind: 'practice' }),
  )
  const view = app.system.service.view('alpha')
  app.system.answer('alpha', {
    requestId: 'practice',
    activityId: view.active!.id,
    questionId: 'q1',
    contentHash: view.active!.contentHash,
    answer: '5',
    expectedRevision: view.revision,
  })
  await app.system.wait('alpha')
  const evidenceIds = app.system.repository
    .read('alpha')
    .evidence.filter((item) => item.kind === 'answer')
    .map((item) => item.id)
  const observation = '练习能得到正确结果，保留 developing，下一步需要在新任务中独立验证。'
  app.system.service.recordJudgment(
    'alpha',
    { skillId: SKILL.id, status: 'developing', evidenceIds, reason: observation },
    'observe',
    app.system.repository.read('alpha').revision,
  )
  app.system.service.create({ id: 'beta', goal: '准备一个新的学习目标' })
  const used = app.system.usageLedger.read().length
  const page = await browser(t, base + '/app.html')
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await page.wait(
    'document.querySelector("[data-course-id=alpha] .learning-effort")?.textContent === "累计完成 1 次作答"',
  )
  assert.equal(
    await page.evaluate('document.querySelector("[data-course-id=alpha] .progress-developing").textContent'),
    '1 项能力正在提升',
  )
  assert.equal(
    await page.evaluate('document.querySelector("[data-course-id=alpha] .progress-supported").textContent'),
    '已独立达标 0 项',
  )
  assert.match(
    await page.evaluate<string>(
      'document.querySelector("[data-course-id=beta] .course-learning").textContent',
    ),
    /逐步确定学习重点/,
  )
  assert.equal(await page.evaluate('document.querySelectorAll(".course-progress").length'), 0)
  assert.doesNotMatch(
    await page.evaluate<string>('document.querySelector("[data-course-id=beta]").textContent'),
    /0\s*\/\s*0/,
  )
  fs.mkdirSync(path.join(ROOT, 'data/evals/ui'), { recursive: true })
  await page.screenshot(path.join(ROOT, 'data/evals/ui/learning-progress-home.png'), false)
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  })
  await page.wait('document.querySelector("#rail").getBoundingClientRect().right <= 1')
  await page.evaluate('document.querySelector("[data-course-id=alpha]").scrollIntoView({block:"center"})')
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true)
  await page.screenshot(path.join(ROOT, 'data/evals/ui/learning-progress-mobile.png'), false)
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await page.evaluate('document.querySelector("[data-course-id=alpha]").click()')
  await page.wait(
    '!!document.querySelector("#feedback-input") && !!document.querySelector("details[data-skill-id]")',
  )
  assert.equal(
    await page.evaluate('document.querySelector("#profile-panel .learning-effort").textContent'),
    '累计完成 1 次作答',
  )
  assert.equal(
    await page.evaluate('document.querySelector(".skill-evidence-count").textContent'),
    '已完成 1 次相关作答',
  )
  const visibleObservation = await page.evaluate<string>(
    'document.querySelector(".skill-observation").textContent',
  )
    assert.match(visibleObservation, /保留\s*“正在建立能力”/)
  assert.doesNotMatch(visibleObservation, /\bdeveloping\b/)
  assert.equal(app.system.repository.read('alpha').judgments[SKILL.id].reason, observation)
  await page.evaluate(
    'document.querySelector("details[data-skill-id] summary").click();document.querySelector("#feedback-input").value="稍后继续";document.querySelector("#feedback-input").dispatchEvent(new Event("input"))',
  )
  const updated = '已保留这次练习成果，下次将在不同情境中确认独立完成能力。'
  app.system.service.recordJudgment(
    'alpha',
    { skillId: SKILL.id, status: 'developing', evidenceIds, reason: updated },
    'update-observation',
    app.system.repository.read('alpha').revision,
  )
  await page.wait('document.querySelector(".skill-observation")?.textContent.includes("不同情境")')
  assert.equal(await page.evaluate('document.querySelector("details[data-skill-id]").open'), true)
  assert.equal(await page.evaluate('document.querySelector("#feedback-input").value'), '稍后继续')
  assert.equal(await page.evaluate('document.querySelectorAll(".interaction-surface textarea").length'), 1)
  await page.screenshot(path.join(ROOT, 'data/evals/ui/learning-progress-detail.png'), false)
  assert.equal(app.system.usageLedger.read().length, used)
})

it('网页能创建目标、接受 agent 活动、选择答案并显示真实反馈', { skip: !hasChrome }, async (t) => {
  const content = activity()
  content.kind = 'diagnostic'
  content.questions[0] = {
    ...content.questions[0],
    type: 'choice',
    answer: 'A',
    choices: ['5', '6', '7', '8'],
  }
  const fixture = systemFixture(
    t,
    scriptedTransport([
      toolReply('update_curriculum', { skills: [SKILL], reason: '先明确需要检验的能力' }),
      toolReply('present_activity', content),
      toolReply('ask_learner', {
        question: '你希望继续还是先回顾一下？',
        reason: '根据刚才的作答决定下一步',
      }),
    ]),
  )
  const app = createTutorServer(fixture.options)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const base = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port
  const page = await browser(t, base + '/app.html#/new')
  await page.wait('!!document.querySelector("#goal-form")')
  await page.evaluate(
    'document.querySelector("#new-goal").value="掌握整数加法";document.querySelector("#goal-form").requestSubmit()',
  )
  await page.wait('!!document.querySelector(".choice") && !document.querySelector(".choice").disabled')
  const body = await page.evaluate<string>('document.body.innerText')
  assert.match(body, /独立完成计算/)
  const courseId = await page.evaluate<string>('location.hash.split("/")[2]')
  await page.evaluate(
    'document.querySelector(".choice").click();document.querySelector("#answer-form").requestSubmit()',
  )
  await page.wait('!!document.querySelector(".message.grade")')
  assert.match(await page.evaluate<string>('document.body.innerText'), /100%/)
  assert.equal(app.system.service.view(courseId).supported, 0)
})

it('长反馈分层显示，旧正文保留且展开依据和手机阅读不触发模型', { skip: !hasChrome }, async (t) => {
  const fixture = systemFixture(t, scriptedTransport([]))
  const app = createTutorServer(fixture.options)
  const skill = {
    ...SKILL,
    id: 'redis-leaderboard',
    title: '设计 Redis 排行榜',
    description: '正确选择数据结构并保证积分更新的一致性',
    unit: 'Redis 应用',
    criteria: [
      { id: 'structure', description: '选择适合排序的数据结构', critical: true },
      { id: 'commands', description: '准确使用增分与取榜命令', critical: true },
      { id: 'atomicity', description: '保证增分与过期设置的原子性', critical: true },
      { id: 'tradeoffs', description: '说明结构成本与 TTL 设计', critical: false },
    ],
  }
  app.system.service.create({ id: 'alpha', goal: '掌握 Redis 排行榜的命令、原子性与过期策略' })
  app.system.service.updateCurriculum('alpha', { skills: [skill], reason: '显示验证' }, 'seed', 0)
  app.system.service.presentActivity('alpha', activity('', '', {
    kind: 'practice',
    title: '排行榜：积分更新与一致性',
    body: '分析排行榜方案，说明数据结构、增分与取榜命令，以及过期设置的原子性。',
    skillIds: [skill.id],
    questions: [LEGACY_CHINESE_FEEDBACK, LEGACY_FEEDBACK, '结构化评分展示验证'].map((_, index) => ({
      id: 'q' + index,
      type: 'open',
      prompt: '请解释排行榜的实现与关键取舍。',
      answer: '使用 ZSET 与 ZINCRBY，通过事务保证增分与设置过期时间的原子性。',
      criterionIds: skill.criteria.map((item) => item.id),
      dimension: 'application',
      difficulty: 2,
    })),
  }), 'present', 1, 'display-test')
  for (const [index, feedback] of [LEGACY_CHINESE_FEEDBACK, LEGACY_FEEDBACK, '结构化评分展示验证'].entries()) {
    const view = app.system.service.view('alpha')
    app.system.service.beginAnswer('alpha', {
      requestId: 'answer-' + index,
      activityId: view.active!.id,
      questionId: 'q' + index,
      contentHash: view.active!.contentHash,
      answer: '使用 ZSET；以用户 ID 作为 member、积分作为 score，再通过 Pipeline 设置过期。',
      expectedRevision: view.revision,
    })
    app.system.service.commitAnswer('alpha', 'answer-' + index, {
      score: 0.35,
      correct: false,
      feedback: typeof feedback === 'string' ? feedback : '',
      ...(index === 2 ? { feedbackSections: FEEDBACK_SECTIONS, execution: { passed: 1, total: 2, results: [] } } : {}),
      criteria: skill.criteria.map((item, criterionIndex) => ({
        id: item.id,
        met: criterionIndex === 0,
        note: criterionIndex === 0 ? '数据结构选择合理。' : '需要补充具体命令、保证原子性并说明设计取舍。',
      })),
    })
  }
  const before = app.system.repository.read('alpha')
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const page = await browser(t, 'http://127.0.0.1:' + (app.server.address() as { port: number }).port + '/app.html#/course/alpha')
  await page.command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await page.wait('document.querySelectorAll(".message.grade").length === 3')
  assert.equal(await page.evaluate('document.querySelectorAll(".message.grade")[0].querySelectorAll(".prose-chinese-list li").length'), 3)
  assert.equal(await page.evaluate('document.querySelectorAll(".message.grade")[1].querySelectorAll(".prose ol li").length'), 4)
  assert.equal(await page.evaluate('document.querySelectorAll(".message.grade")[2].querySelectorAll(".grade-improvements > li").length'), 3)
  assert.equal(await page.evaluate('document.querySelectorAll(".message.grade")[2].querySelectorAll(".grade-strengths > li").length'), 1)
  assert.equal(await page.evaluate('document.querySelectorAll(".message.grade")[2].querySelector(".grade-summary").textContent'), FEEDBACK_SECTIONS.summary)
  assert.equal(await page.evaluate('document.querySelectorAll(".message.grade")[2].querySelector(".grade-correction pre code").textContent.includes("CONFIG GET appendfsync")'), true)
  assert.equal(await page.evaluate('getComputedStyle(document.querySelector(".message.grade .prose > p:first-child")).fontWeight'), '400')
  assert.equal(await page.evaluate('document.querySelectorAll(".grade-details[open]").length'), 0)
  assert.equal(await page.evaluate('document.querySelectorAll(".grade-details summary span")[0].textContent'), '1/4 项满足')
  await page.evaluate('document.querySelectorAll(".grade-details summary")[0].click()')
  assert.equal(await page.evaluate('document.querySelectorAll(".grade-details")[0].open'), true)
  assert.equal(await page.evaluate('document.querySelectorAll(".grade-criteria-list strong")[0].textContent'), skill.criteria[0].description)
  await page.evaluate('document.querySelectorAll(".grade-details summary")[0].click()')
  const screenshotDirectory = path.join(ROOT, 'data/evals/ui')
  fs.mkdirSync(screenshotDirectory, { recursive: true })
  async function captureFeedback(name: string) {
    const clip = await page.evaluate(`(()=>{const r=document.querySelectorAll('.message.grade')[2].getBoundingClientRect();return{x:r.left+scrollX-10,y:r.top+scrollY-10,width:r.width+20,height:r.height+20,scale:1}})()`)
    const result = await page.command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip })
    fs.writeFileSync(path.join(screenshotDirectory, name), Buffer.from(result.data, 'base64'))
  }
  await captureFeedback('feedback-readable-desktop.png')
  for (const width of [390, 320]) {
    await page.command('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true })
    assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
    const code = await page.evaluate<string>('document.querySelector(".grade-feedback pre code").textContent')
    assert.ok(code.includes('CONFIG GET appendfsync'))
    assert.ok(code.includes('LASTSAVE'))
    assert.equal(await page.evaluate('document.querySelectorAll(".grade-feedback .grade-improvements > li").length'), 3)
    if (width === 390) await captureFeedback('feedback-readable-mobile.png')
  }
  await page.evaluate('document.querySelector("#refresh-study").click()')
  await page.wait('document.querySelectorAll(".message.grade").length === 3')
  assert.deepEqual(app.system.repository.read('alpha'), before)
  assert.equal(app.system.usageLedger.read().length, 0)
})

it('已保存的双转义教学活动显示为段落、列表和引用，刷新不改写原文', { skip: !hasChrome }, async (t) => {
  const fixture = systemFixture(t, scriptedTransport([]))
  const app = createTutorServer(fixture.options)
  app.system.service.create({ id: 'alpha', goal: '学会英语闲聊中的回应与具体追问' })
  const skill = {
    ...SKILL,
    id: 'followup',
    title: '回应与追问',
    description: '回应信息并提出相关的具体问题',
    criteria: [{ id: 'followup-structure', description: '回应、个人细节和相关追问完整', critical: true }],
  }
  app.system.service.updateCurriculum('alpha', { skills: [skill], reason: '显示验证' }, 'seed', 0)
  const lessonBody = ESCAPED_LESSON + '\n\n**`MULTI/EXEC` 能隔离执行一组命令**，但运行时错误不会自动回滚。'
  const content = activity('', '', {
    kind: 'practice',
    title: '接住话轮：先回应，再具体追问',
    body: lessonBody,
    skillIds: ['followup'],
    questions: [
      {
        id: 'q1',
        type: 'open',
        prompt: '请写三句英语回复',
        answer: 'That sounds busy. I also changed jobs last year. What do you like most about your new team?',
        criterionIds: ['followup-structure'],
        dimension: 'application',
        difficulty: 2,
      },
    ],
  })
  app.system.service.presentActivity('alpha', content, 'present', 1, 'display-test')
  const revision = app.system.repository.read('alpha').revision
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const page = await browser(
    t,
    'http://127.0.0.1:' + (app.server.address() as { port: number }).port + '/app.html#/course/alpha',
  )
  await page.wait('!!document.querySelector(".message blockquote")')
  assert.equal(await page.evaluate('document.querySelector(".message .prose strong code")?.textContent'), 'MULTI/EXEC')
  assert.equal(
    await page.evaluate('[...document.querySelectorAll(".message .prose strong")].find(node=>node.textContent==="MULTI/EXEC 能隔离执行一组命令")?.textContent'),
    'MULTI/EXEC 能隔离执行一组命令',
  )
  assert.equal(await page.evaluate('document.querySelectorAll(".message ol li").length'), 3)
  assert.equal(await page.evaluate('document.querySelectorAll(".message ul li").length'), 3)
  assert.equal(await page.evaluate('document.querySelector(".message").innerText.includes("\\\\n")'), false)
  await page.evaluate('document.querySelector("#refresh-study").click()')
  await page.wait('!!document.querySelector(".message blockquote")')
  assert.equal(app.system.service.view('alpha').active!.body, lessonBody)
  assert.equal(app.system.repository.read('alpha').revision, revision)
  assert.equal(app.system.usageLedger.read().length, 0)
})

it('提交失败恢复控件，刷新与 SSE 重连不复制反馈', { skip: !hasChrome }, async (t) => {
  const content = activity()
  content.questions[0] = {
    ...content.questions[0],
    type: 'open',
    prompt: '解释 2+3 的合并过程',
    answer: '两个和三个合成五个',
  }
  const fixture = systemFixture(
    t,
    scriptedTransport([
      toolReply('present_activity', content),
      toolReply('ask_learner', { question: '需要继续吗？', reason: '等待下一步' }),
    ]),
  )
  fixture.system.service.create({ id: 'alpha', goal: '掌握整数加法' })
  fixture.system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '近期目标' }, 'seed', 0)
  const app = createTutorServer(fixture.options)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const base = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port
  app.system.start('alpha', { requestId: 'first' })
  await app.system.wait('alpha')
  const page = await browser(t, base + '/app.html#/course/alpha')
  await page.wait('!!document.querySelector(".answer-box")')
  await page.evaluate(
    'window.__fetch=window.fetch;window.fetch=(url,options)=>String(url).endsWith("/answer")?Promise.resolve(new Response(JSON.stringify({ok:false,error:{message:"测试临时失败"}}),{status:503,headers:{"content-type":"application/json"}})):window.__fetch(url,options);document.querySelector(".answer-box").value="我的完整解释";document.querySelector(".answer-box").dispatchEvent(new Event("input"));document.querySelector("#answer-form").requestSubmit()',
  )
  await page.wait(
    'document.querySelector(".question-error") && !document.querySelector(".submit-answer").disabled',
  )
  assert.equal(await page.evaluate('document.querySelector(".answer-box").value'), '我的完整解释')
  await page.evaluate('window.fetch=window.__fetch')
  await page.evaluate('document.querySelector("#answer-form").requestSubmit()')
  await page.wait('!!document.querySelector(".message.grade")')
  const count = await page.evaluate<number>('document.querySelectorAll(".message.grade").length')
  await page.evaluate('document.querySelector("#refresh-study").click()')
  await page.wait('document.querySelectorAll(".message.grade").length > 0')
  assert.equal(await page.evaluate<number>('document.querySelectorAll(".message.grade").length'), count)
})

it('页面刷新后从服务端恢复未提交的多行草稿', { skip: !hasChrome }, async (t) => {
  const content = activity()
  content.questions[0] = {
    ...content.questions[0],
    type: 'open',
    prompt: '解释合并过程',
    answer: '合并得到五个',
  }
  const fixture = systemFixture(t, scriptedTransport([toolReply('present_activity', content)]))
  fixture.system.service.create({ id: 'alpha', goal: '掌握整数加法' })
  fixture.system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '近期目标' }, 'seed', 0)
  const app = createTutorServer(fixture.options)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const base = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port
  app.system.start('alpha', { requestId: 'first' })
  await app.system.wait('alpha')
  const page = await browser(t, base + '/app.html#/course/alpha')
  await page.wait('!!document.querySelector(".answer-box")')
  await page.evaluate(
    'document.querySelector(".answer-box").value="第一行\\n第二行";document.querySelector(".answer-box").dispatchEvent(new Event("input"))',
  )
  await page.wait(
    '(async()=>{const result=await fetch("/api/courses/alpha").then(r=>r.json());return result.course.active.draft.text==="第一行\\n第二行"})()',
  )
  await page.evaluate('sessionStorage.clear()')
  await page.command('Page.reload', {})
  await page.wait('document.querySelector(".answer-box")?.value === "第一行\\n第二行"')
  assert.equal(
    app.system.repository.read('alpha').evidence.filter((item) => item.kind === 'answer').length,
    0,
  )
})

it('设置页能切换判断方式，连接测试不启用配置，保存后可再次关闭', { skip: !hasChrome }, async (t) => {
  let calls = 0
  let requestedUrl = '',
    requestedModel = ''
  const fixture = systemFixture(t, scriptedTransport([]))
  const app = createTutorServer({
    ...fixture.options,
    judgmentFetch: judgmentFetch((request, url) => {
      calls++
      requestedUrl = url
      requestedModel = request.model
    }, noulReply),
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const page = await browser(
    t,
    'http://127.0.0.1:' + (app.server.address() as { port: number }).port + '/app.html',
  )
  await page.wait('!!document.querySelector("#top-settings")')
  await page.evaluate('document.querySelector("#top-settings").click()')
  await page.wait('document.querySelector(".settings-form fieldset")?.disabled === false')
  assert.equal(await page.evaluate('document.querySelector("[name=judgmentProvider]").value'), 'llm')
  assert.equal(await page.evaluate('document.querySelector(".typesafe-fields").hidden'), true)
  await page.evaluate(
    'document.querySelector(".judgment-settings").open=true;document.querySelector("[name=judgmentProvider]").value="typesafe";document.querySelector("[name=judgmentProvider]").dispatchEvent(new Event("change"))',
  )
  assert.equal(await page.evaluate('document.querySelector(".typesafe-fields").hidden'), false)
  assert.equal(await page.evaluate('document.querySelector("[name=judgmentApiKey]").required'), true)
  await page.evaluate(
    'document.querySelector("[name=judgmentApiKey]").value="browser-fast-secret";document.querySelector("[name=reviewModel]").value="review-fixture";document.querySelector("[name=judgmentConfidence]").value="95.5";document.querySelector("[name=judgmentSeconds]").value="1.234";document.querySelector("[name=judgmentBaseUrl]").value="https://emrank.tech/v1/decisions";document.querySelector("[name=judgmentUrlMode]").value="endpoint";document.querySelector("[name=judgmentUrlMode]").dispatchEvent(new Event("change"));document.querySelector("[name=judgmentQuestionType]").value="noul";document.querySelector("[name=judgmentQuestionType]").dispatchEvent(new Event("change"));document.querySelector("[name=judgmentModel]").value="commandcode/jev-1.14.0";document.querySelector(".settings-judge-test").click()',
  )
  await page.wait('document.querySelector(".settings-status").textContent.includes("已连通")')
  assert.equal(app.system.models.publicConfig().judgment.provider, 'llm')
  assert.equal(requestedUrl, 'https://emrank.tech/v1/decisions')
  assert.equal(requestedModel, 'commandcode/jev-1.14.0')
  await page.evaluate('document.querySelector(".settings-form").requestSubmit()')
  await page.wait('document.querySelector(".settings-status").textContent.includes("已保存")')
  assert.equal(app.system.models.publicConfig().judgment.provider, 'typesafe')
  assert.equal(app.system.models.publicConfig().judgment.minimumConfidence, 0.955)
  assert.equal(app.system.models.publicConfig().judgment.timeoutMs, 1234)
  assert.equal(app.system.models.publicConfig().judgment.urlMode, 'endpoint')
  assert.equal(app.system.models.publicConfig().judgment.questionType, 'noul')
  assert.equal(await page.evaluate('document.querySelector("[name=judgmentApiKey]").value'), '')
  assert.equal(JSON.stringify(app.system.models.publicConfig()).includes('browser-fast-secret'), false)
  await page.evaluate(
    'document.querySelector("[name=judgmentProvider]").value="llm";document.querySelector("[name=judgmentProvider]").dispatchEvent(new Event("change"));document.querySelector(".settings-form").requestSubmit()',
  )
  await page.wait(
    '(async()=>{const result=await fetch("/api/model-config").then(r=>r.json());return result.config.judgment.provider==="llm"})()',
  )
  assert.equal(app.system.models.environment().TUTOR_JUDGMENT_PROVIDER, 'llm')
  assert.equal(await page.evaluate('document.querySelector(".typesafe-fields").hidden'), true)
  assert.equal(calls, 1)
})

it('长对话底部提交后立即显示处理状态，滚动历史时仍能暂停并恢复', { skip: !hasChrome }, async (t) => {
  let release!: () => void
  const grading = new Promise<void>((resolve) => {
    release = resolve
  })
  t.after(() => release())
  const transport = scriptedTransport([toolReply('continue_activity', { reason: '继续下一题' })])
  const fixture = systemFixture(t, async (request, signal, onChunk) => {
    if (
      request.messages.some((message) => message.role === 'system' && message.content?.includes('独立阅卷员'))
    ) {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        grading.then(resolve)
      })
    }
    return transport(request, signal, onChunk)
  })
  const app = createTutorServer(fixture.options)
  app.system.service.create({ id: 'alpha', goal: '掌握整数加法' })
  app.system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '近期目标' }, 'seed', 0)
  longHistory(app.system)
  const content = activity()
  content.questions[0].type = 'open'
  content.questions.push({ ...content.questions[0], id: 'q2', prompt: '5+6=?', answer: '11' })
  app.system.service.presentActivity(
    'alpha',
    content,
    'present',
    app.system.repository.read('alpha').revision,
    'seed',
  )
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const base = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port
  const page = await browser(t, base + '/app.html#/course/alpha')
  await page.wait('!!document.querySelector(".answer-box")')
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await page.wait('innerWidth === 1280')
  const immediate = await page.evaluate<{
    label: string
    busy: string
    disabled: boolean
    visible: boolean
    scroll: number
  }>(
    'window.scrollTo(0,document.body.scrollHeight);window.__fetch=window.fetch;window.fetch=async(url,options)=>{const response=await window.__fetch(url,options);if(String(url).endsWith("/answer"))await new Promise(resolve=>window.__releaseAnswer=resolve);return response};document.querySelector(".answer-box").value="5";document.querySelector(".answer-box").dispatchEvent(new Event("input"));document.querySelector("#answer-form").requestSubmit();(()=>{const submit=document.querySelector(".submit-answer"),rect=document.querySelector("#tutor-status").getBoundingClientRect();return{label:submit.textContent,busy:submit.getAttribute("aria-busy"),disabled:submit.disabled,visible:rect.top>=0&&rect.bottom<=innerHeight,scroll:scrollY}})()',
  )
  assert.equal(immediate.busy, 'true')
  assert.match(immediate.label, /提交中/)
  assert.equal(immediate.disabled, true)
  assert.equal(immediate.visible, true)
  assert.ok(immediate.scroll > 1500)
  await page.wait('typeof window.__releaseAnswer === "function"')
  await page.evaluate('window.__releaseAnswer()')
  await page.wait(
    '!document.querySelector(".pause-processing").disabled && parseInt(document.querySelector("#tutor-status .elapsed").textContent)>=1',
  )
  await page.evaluate('window.scrollTo(0,100)')
  await page.wait('document.querySelector("#tutor-status").classList.contains("floating")')
  const floating = await page.evaluate(
    '(()=>{const r=document.querySelector("#tutor-status").getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight})()',
  )
  assert.equal(floating, true)
  fs.mkdirSync(path.join(ROOT, 'data/evals/ui'), { recursive: true })
  await page.screenshot(path.join(ROOT, 'data/evals/ui/interaction-status-busy.png'), false)
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  })
  await page.wait(
    'document.querySelector("#rail").getBoundingClientRect().right<=1 && document.querySelector("#tutor-status").getBoundingClientRect().right<=innerWidth',
  )
  assert.equal(
    await page.evaluate(
      'document.body.scrollWidth<=innerWidth && document.querySelector("#tutor-status").getBoundingClientRect().left>=0',
    ),
    true,
  )
  await page.screenshot(path.join(ROOT, 'data/evals/ui/interaction-status-mobile.png'), false)
  await page.evaluate('document.querySelector(".pause-processing").click()')
  await page.wait(
    'document.querySelector("#tutor-status .phase").textContent.includes("已暂停") && !document.querySelector("#tutor-status").classList.contains("floating")',
  )
  const paused = app.system.repository.read('alpha')
  assert.equal(paused.pendingAnswer!.questionId, 'q1')
  assert.equal(
    app.system.repository.asset<{ answer: string }>('alpha', paused.pendingAnswer!.asset).answer,
    '5',
  )
  release()
  await page.evaluate(
    'window.scrollTo(0,document.body.scrollHeight);[...document.querySelectorAll("#interaction-panel button")].find(button=>button.textContent.includes("恢复评分")).click()',
  )
  await page.wait(
    'document.querySelector(".question-prompt")?.textContent.includes("5+6") && !document.querySelector(".submit-answer").disabled',
  )
  assert.equal(
    app.system.repository.read('alpha').evidence.filter((item) => item.kind === 'answer').length,
    1,
  )
  assert.equal(
    await page.evaluate('document.querySelector(".submit-answer").getAttribute("aria-busy")'),
    'false',
  )
})

it(
  '反馈发送的等待提示靠近输入区，提前到达的 SSE 完成不会让按钮或状态卡住',
  { skip: !hasChrome },
  async (t) => {
    const fixture = systemFixture(
      t,
      scriptedTransport([
        toolReply('ask_learner', { question: '我们按这个思路继续看一个例子。', reason: '回答学员反馈' }),
      ]),
    )
    const app = createTutorServer(fixture.options)
    app.system.service.create({ id: 'alpha', goal: '掌握整数加法' })
    app.system.service.updateCurriculum('alpha', { skills: [SKILL], reason: '近期目标' }, 'seed', 0)
    longHistory(app.system)
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    t.after(async () => {
      app.server.closeAllConnections()
      await app.close()
    })
    const page = await browser(
      t,
      'http://127.0.0.1:' + (app.server.address() as { port: number }).port + '/app.html#/course/alpha',
    )
    await page.wait('!!document.querySelector("#feedback-input")')
    const immediate = await page.evaluate<{ label: string; busy: string; visible: boolean }>(
      'window.scrollTo(0,document.body.scrollHeight);window.__fetch=window.fetch;window.fetch=async(url,options)=>{const response=await window.__fetch(url,options);if(String(url).endsWith("/turn"))await new Promise(resolve=>window.__releaseTurn=resolve);return response};document.querySelector("#feedback-input").value="请进一步解释";document.querySelector(".send-message").click();(()=>{const button=document.querySelector(".send-message"),r=document.querySelector("#tutor-status").getBoundingClientRect();return{label:button.textContent,busy:button.getAttribute("aria-busy"),visible:r.top>=0&&r.bottom<=innerHeight}})()',
    )
    assert.match(immediate.label, /发送中/)
    assert.equal(immediate.busy, 'true')
    assert.equal(immediate.visible, true)
    await page.wait(
      'typeof window.__releaseTurn === "function" && document.body.innerText.includes("我们按这个思路继续看一个例子")',
    )
    assert.equal(await page.evaluate('document.querySelector(".send-message").disabled'), true)
    await page.evaluate('window.__releaseTurn()')
    await page.wait(
      '!document.querySelector(".send-message").disabled && document.querySelector("#feedback-input").value === ""',
    )
    assert.equal(
      await page.evaluate('document.querySelector(".send-message").getAttribute("aria-busy")'),
      'false',
    )
    assert.equal(
      await page.evaluate('document.querySelector("#tutor-status .phase").textContent'),
      '轮到你了',
    )
    assert.equal(
      app.system.repository
        .read('alpha')
        .evidence.filter((item) => item.kind === 'feedback' && item.summary === '请进一步解释').length,
      1,
    )
  },
)
