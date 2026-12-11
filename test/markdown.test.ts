import { it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { ESCAPED_LESSON, LEGACY_FEEDBACK, LEGACY_CHINESE_FEEDBACK, STRUCTURED_FEEDBACK } from './fixtures/markdown.ts'
import { feedbackMarkdown } from '../src/domain/feedback.ts'
import { FEEDBACK_SECTIONS } from './fixtures/markdown.ts'

const browser = {
  TutorMd: undefined as unknown as {
    normalizeText(value: string): string
    toHtml(value: string, options?: { readable?: boolean }): string
    inlineText(value: string): string
  },
}
vm.runInNewContext(fs.readFileSync(path.join(import.meta.dirname, '../static/md.js'), 'utf8'), {
  window: browser,
})
const md = browser.TutorMd

it('双转义教学正文恢复段落、三步编号、引用与项目符号', () => {
  const html = md.toHtml(ESCAPED_LESSON)
  assert.equal(html.includes('\\n'), false)
  assert.equal((html.match(/<ol>/g) ?? []).length, 1)
  assert.equal((html.match(/<ul>/g) ?? []).length, 1)
  assert.equal((html.match(/<li>/g) ?? []).length, 6)
  assert.match(html, /<blockquote><p>“I started a new job last month\./)
  assert.match(html, /<strong>接住对方的话，再追问<\/strong>/)
  assert.equal(md.normalizeText(md.normalizeText(ESCAPED_LESSON)), md.normalizeText(ESCAPED_LESSON))
})

it('真实换行、不同编号样式与 tilde 代码围栏正常显示', () => {
  const html = md.toHtml(
    '## 步骤\r\n\r\n2) 第二步\r\n3) 第三步\r\n\r\n> 第一行\r\n> 第二行\r\n\r\n~~~js\r\nconsole.log("ok");\r\n~~~',
  )
  assert.match(html, /<ol start="2">/)
  assert.match(html, /<blockquote><p>第一行<br>第二行<\/p><\/blockquote>/)
  assert.match(html, /<pre><code>console\.log\(&quot;ok&quot;\);<\/code><\/pre>/)
})

it('代码中的换行转义、粗体标记、Windows 路径和数学命令保持原样', () => {
  const code = 'const text = "line\\nnext";\nconst marker = "**literal**";'
  const source =
    '说明：\\n\\n```javascript\n' +
    code +
    '\n```\n' +
    '行内代码 `\\n` 与 `**literal**`。\\n\\n' +
    '路径 C:\\new\\root\\file.txt，数学 \\nabla_x、\\nu 和 \\neq。'
  const normalized = md.normalizeText(source)
  assert.ok(normalized.includes(code))
  assert.ok(normalized.includes('C:\\new\\root\\file.txt'))
  assert.ok(normalized.includes('\\nabla_x、\\nu 和 \\neq'))
  const html = md.toHtml(source)
  assert.match(html, /<code>\\n<\/code>/)
  assert.match(html, /<code>\*\*literal\*\*<\/code>/)
  assert.ok(html.includes('line\\nnext'))
  assert.equal(html.includes('<strong>literal</strong>'), false)
})

it('加粗可以跨行内代码，代码中的标记仍按字面显示', () => {
  const source = [
    '- **`MULTI/EXEC` 能隔离执行一组命令**，但运行时错误不会自动回滚；需要条件判断时可配合 `WATCH`。',
    '- **`SET key <token> NX PX <ttl>` 获取锁**，释放时用 `Lua` 校验 token。',
    '- `**literal bold**` 保留代码中的星号。',
  ].join('\n')
  const html = md.toHtml(source)
  assert.match(html, /<li><strong><code>MULTI\/EXEC<\/code> 能隔离执行一组命令<\/strong>，但运行时错误不会自动回滚；需要条件判断时可配合 <code>WATCH<\/code>。<\/li>/)
  assert.match(html, /<strong><code>SET key &lt;token&gt; NX PX &lt;ttl&gt;<\/code> 获取锁<\/strong>，释放时用 <code>Lua<\/code>/)
  assert.match(html, /<code>\*\*literal bold\*\*<\/code>/)
  assert.equal(html.replace(/<code>[\s\S]*?<\/code>/g, '').includes('**'), false)
  assert.equal(md.inlineText('**`MULTI/EXEC` 能隔离执行一组命令**'), '<strong><code>MULTI/EXEC</code> 能隔离执行一组命令</strong>')
  assert.equal(md.inlineText('**时间复杂度 O(n * m) 的原因**'), '<strong>时间复杂度 O(n * m) 的原因</strong>')
})

it('没有文档换行迹象的转义说明不被解码，HTML 始终作为文本', () => {
  const literal = '解释字符 "\\n" 和 "\\r"，正则 `\\n`。'
  assert.equal(md.normalizeText(literal), literal)
  const html = md.toHtml('<img src=x onerror="alert(1)">\n> <script>alert(1)</script>\n`<b>code</b>`')
  assert.equal(html.includes('<img'), false)
  assert.equal(html.includes('<script>'), false)
  assert.equal(html.includes('<b>code</b>'), false)
  assert.ok(html.includes('&lt;script&gt;'))
})

it('旧反馈的连续编号显示为列表，建议单独成段且正文完整保留', () => {
  const html = md.toHtml(LEGACY_FEEDBACK, { readable: true })
  assert.equal((html.match(/<ol>/g) ?? []).length, 1)
  assert.equal((html.match(/<li>/g) ?? []).length, 4)
  assert.match(html, /<\/ol>\n<p>建议给出/)
  const plain = html.replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/\s+/g, '')
  assert.equal(plain, LEGACY_FEEDBACK.replace(/[1-4]\)\s*/g, '').replace(/\s+/g, ''))
  assert.equal((md.toHtml(LEGACY_FEEDBACK).match(/<p>/g) ?? []).length, 1)
})

it('长段落在完整句子和明确转折处换段，不切开引号与行内代码', () => {
  const quote = '“1) 示例。2) 另一个示例。建议保留完整引用。”'
  const literal = '`const steps = "1) first。2) second";`'
  const source = '你已理解基本思路，但还需要分析并发场景。首先，' +
    '本次操作必须校验 token，旧持有者不能删除或续期其他实例的锁。'.repeat(5) +
    quote + literal + '其次，需要结合进程暂停的时序分析安全边界。' +
    '恢复后的旧持有者必须重新确认租约，并处理重复执行带来的风险。'.repeat(4) +
    '建议先画出 A 暂停、B 加锁、A 恢复的时序。'
  const html = md.toHtml(source, { readable: true })
  assert.ok((html.match(/<p>/g) ?? []).length >= 4)
  assert.match(html, /<\/p>\n<p>首先/)
  assert.match(html, /<\/p>\n<p>其次/)
  assert.match(html, /<\/p>\n<p>建议/)
  assert.ok(html.includes(quote))
  assert.ok(html.includes('<code>const steps = &quot;1) first。2) second&quot;;</code>'))
  assert.equal(html.includes('<ol>'), false)
})

it('已有结构的 Markdown、代码围栏和版本号不会被自动分段改写', () => {
  assert.equal(md.toHtml(STRUCTURED_FEEDBACK, { readable: true }), md.toHtml(STRUCTURED_FEEDBACK))
  const source = 'Redis 6.2+ 可以使用 ZRANGE。' + '请检查命令参数和过期设置，并逐项说明一致性约束。'.repeat(10) +
    '\n\n```text\n' + '1) 不拆开代码。2) 仍是代码。'.repeat(15) + '\n```'
  const html = md.toHtml(source, { readable: true })
  assert.equal(html.includes('<ol>'), false)
  assert.ok(html.includes('<pre><code>' + '1) 不拆开代码。2) 仍是代码。'.repeat(15) + '</code></pre>'))
  assert.equal(md.toHtml('一段简短反馈。', { readable: true }), '<p>一段简短反馈。</p>')
})

it('列表中的空行、说明段落、嵌套要点和代码围栏保持同一层级', () => {
  const source = [
    '### 修正',
    '',
    '1. **保证原子性**',
    '',
    '   将增分和过期设置放在同一个事务中。',
    '',
    '   ```redis',
    '   MULTI',
    '   ZINCRBY leaderboard 10 user-42',
    '   EXPIRE leaderboard 86400',
    '   EXEC',
    '   ```',
    '',
    '2. **说明边界**',
    '   - 事务保证执行期间不会插入其他客户端的命令。',
    '   - 运行时命令错误仍需单独处理。',
    '',
    '### 下一步',
    '',
    '完成一个具体方案。',
  ].join('\n')
  const html = md.toHtml(source, { readable: true })
  assert.equal((html.match(/<ol>/g) ?? []).length, 1)
  assert.equal((html.match(/<ul>/g) ?? []).length, 1)
  assert.match(html, /<li><p><strong>保证原子性<\/strong><\/p>/)
  assert.match(html, /<pre><code>MULTI\nZINCRBY leaderboard 10 user-42\nEXPIRE leaderboard 86400\nEXEC<\/code><\/pre>\n?<\/li>/)
  assert.match(html, /<\/ol>\n<h3>下一步<\/h3>/)
  assert.equal((md.toHtml(STRUCTURED_FEEDBACK).match(/<ol>/g) ?? []).length, 1)
})

it('一整段从序号开始的旧反馈也能展开为列表', () => {
  const source = LEGACY_FEEDBACK.slice(LEGACY_FEEDBACK.indexOf('1)'))
  const html = md.toHtml(source, { readable: true })
  assert.ok(html.startsWith('<ol>'))
  assert.equal((html.match(/<li>/g) ?? []).length, 4)
  assert.match(html, /<\/ol>\n<p>建议给出/)
})

it('中文连续编号分开显示且完整保留原文，不拆引用或跳号的自然语言', () => {
  const html = md.toHtml(LEGACY_CHINESE_FEEDBACK, { readable: true })
  assert.match(html, /<ol class="prose-chinese-list">/)
  assert.equal((html.match(/<li>/g) ?? []).length, 3)
  assert.match(html, /<li><span class="prose-item-number">第一，<\/span><p>对 AOF 的/)
  assert.match(html, /<li><span class="prose-item-number">第三，<\/span><p>未提出主从/)
  assert.match(html, /<\/ol>\n<p>建议补充/)
  assert.equal(html.replace(/<[^>]*>/g, '').replace(/\s+/g, ''), LEGACY_CHINESE_FEEDBACK.replace(/\s+/g, ''))
  const quoted = '示例：“第一，对照标准。第二，检查边界。”' + '正常解释，不应转为编号列表。'.repeat(20)
  assert.equal(md.toHtml(quoted, { readable: true }).includes('<ol'), false)
  const skipped = LEGACY_CHINESE_FEEDBACK.replace('第二，', '第五，')
  assert.equal(md.toHtml(skipped, { readable: true }).includes('<ol'), false)
})

it('结构化反馈的兼容正文保留章节、独立问题项、修改建议和嵌套代码示例', () => {
  const html = md.toHtml(feedbackMarkdown(FEEDBACK_SECTIONS), { readable: true })
  assert.equal((html.match(/<h3>/g) ?? []).length, 3)
  assert.equal((html.match(/<ol>/g) ?? []).length, 1)
  const numbered = html.match(/<ol>[\s\S]*?<\/ol>/)?.[0] ?? ''
  assert.equal((numbered.match(/<li>/g) ?? []).length, 3)
  assert.match(html, /<strong>明确持久化的数据安全窗口<\/strong>/)
  assert.match(html, /建议：/)
  assert.match(html, /<pre><code>CONFIG GET appendfsync\nLASTSAVE<\/code><\/pre>/)
  assert.match(html, /<\/ol>\n<h3>下一步<\/h3>/)
})
