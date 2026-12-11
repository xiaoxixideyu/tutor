// 教学正文的安全 Markdown 子集；原始内容与代码转义保持可追溯。
;(function () {
  function escHtml(value) {
    return String(value ?? '').replace(
      /[&<>"']/g,
      (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
    )
  }

  function normalizeText(value) {
    const original = String(value ?? '').replace(/\r\n?/g, '\n')
    const protectedText = []
    // 代码、数学命令及路径中的 \n 不是教学段落换行。
    const text = original.replace(
      /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|(`+)[\s\S]*?\2|[A-Za-z]:\\[^\s<>"'`]+|\\(?:nabla|neqslant|nequiv|neq|nu|not|newcommand|newline|nicefrac|rho|right|ref|rangle|renewcommand)(?![A-Za-z])|["']\\{1,2}[nrt]["']/g,
      (part) => {
        protectedText.push(part)
        return '\u0000PROTECTED' + (protectedText.length - 1) + '\u0000'
      },
    )
    const breaks = text.match(/\\{1,2}(?:r\\{1,2})?n/g) ?? []
    const structured = /\\{1,2}n(?:\\{1,2}n|[ \t]*(?:[-*+#>]|\d|[\u3400-\u9fff]))/.test(text)
    const normalized =
      breaks.length >= 2 && structured ? text.replace(/\\{1,2}r\\{1,2}n|\\{1,2}n/g, '\n') : text
    return normalized.replace(/\u0000PROTECTED(\d+)\u0000/g, (_, index) => protectedText[Number(index)] ?? '')
  }

  function plainInline(value) {
    return escHtml(value)
      .replace(/\*\*((?:[^*]|\*(?!\*))+)\*\*/g, '<strong>$1</strong>')
      .replace(/\[资料[:：](\d+)\]/g, '<sup class="cite">[资料:$1]</sup>')
  }

  function inlineText(value) {
    const source = String(value ?? ''),
      pattern = /(`+)([\s\S]*?)\1/g
    const code = []
    let marker = '\u0000TUTOR_INLINE_CODE'
    while (source.includes(marker)) marker += '\u0000'
    const protectedSource = source.replace(pattern, (_, _fence, content) => {
      const index = code.push('<code>' + escHtml(content.replace(/\n/g, ' ')) + '</code>') - 1
      return marker + index + '\u0000'
    })
    return plainInline(protectedSource).replace(
      /\u0000TUTOR_INLINE_CODE\u0000*(\d+)\u0000/g,
      (_, index) => code[Number(index)] ?? '',
    )
  }

  function listItem(line) {
    const unordered = line.match(/^ {0,3}[-*+]\s+(.*)$/)
    if (unordered) return { type: 'ul', content: unordered[1] }
    const ordered = line.match(/^ {0,3}(\d+)[.)]\s+(.*)$/)
    return ordered ? { type: 'ol', content: ordered[2], start: Number(ordered[1]) } : null
  }

  function blockStart(line) {
    return (
      /^ {0,3}(?:#{1,6}\s|>|`{3,}|~{3,})/.test(line) ||
      /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
      !!listItem(line)
    )
  }

  function maskLiterals(source) {
    // 分段只观察正文标点，不切开代码或引号里的例子；输出始终取自原文。
    return source.replace(
      /(`+)[\s\S]*?\1|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』/g,
      (part) => ' '.repeat(part.length),
    )
  }

  function paragraphParts(source) {
    if (source.length < 180) return [source]
    const masked = maskLiterals(source),
      parts = [],
      transition = /^(?:首先[，,：:]|其次[，,：:]|最后[，,：:]|另外[，,：:]|此外[，,：:]|建议|下一步[：:]|接下来[，,：:]|请先)/
    let start = 0
    for (const match of masked.matchAll(/[。！？][ \t]*/g)) {
      const end = match.index + match[0].length,
        nextSection = transition.test(masked.slice(end))
      if (end >= source.length || (!nextSection && (end - start < 140 || source.length - end < 32))) continue
      parts.push(source.slice(start, end))
      start = end
    }
    parts.push(source.slice(start))
    return parts
  }

  function paragraphs(source) {
    return paragraphParts(source)
      .filter((part) => part.trim())
      .map((part) => '<p>' + inlineText(part) + '</p>')
      .join('\n')
  }

  function inlineNumberedItems(source) {
    if (source.length < 180) return []
    const masked = maskLiterals(source),
      numbers = [...masked.matchAll(/(^|[：:；;。][ \t]*|[ \t]+)([1-9]\d?)([)）]|[.、](?=[ \t]))[ \t]*/g)]
        .map((item) => ({ start: item.index + item[1].length, contentStart: item.index + item[0].length, number: Number(item[2]), chinese: false })),
      chineseNumbers = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'],
      chinese = [...masked.matchAll(/(^|[：:；;。！？][ \t]*|[ \t]+)第([一二三四五六七八九十]+)[，、：:][ \t]*/g)]
        .map((item) => ({ start: item.index + item[1].length, contentStart: item.index + item[0].length, number: chineseNumbers.indexOf(item[2]) + 1, chinese: true }))
    // 只处理从 1 开始的连续编号；中文标记仍保留原文，不猜测自然语言中的层级。
    for (const items of [numbers, chinese])
      if (items.length >= 2 && items.every((item, index) => item.number === index + 1)) return items
    return []
  }

  function readableParagraph(source) {
    if (source.length < 180) return '<p>' + inlineText(source) + '</p>'
    const items = inlineNumberedItems(source)
    if (!items.length) return paragraphs(source)
    const out = [paragraphs(source.slice(0, items[0].start)), items[0].chinese ? '<ol class="prose-chinese-list">' : '<ol>']
    let afterword = ''
    items.forEach((item, index) => {
      const start = item.contentStart,
        end = index + 1 < items.length ? items[index + 1].start : source.length
      let content = source.slice(start, end)
      if (index === items.length - 1) {
        const advice = maskLiterals(content).match(/[。！？][ \t]*(?=建议|下一步[：:]|接下来[，,：:]|请先)/)
        if (advice) {
          const boundary = advice.index + advice[0].length
          afterword = content.slice(boundary)
          content = content.slice(0, boundary)
        }
      }
      const label = item.chinese ? '<span class="prose-item-number">第' + ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'][item.number - 1] + '，</span>' : ''
      out.push('<li>' + label + paragraphs(content) + '</li>')
    })
    out.push('</ol>', paragraphs(afterword))
    return out.filter(Boolean).join('\n')
  }

  function renderBlocks(lines, options = {}) {
    const out = []
    for (let index = 0; index < lines.length; ) {
      const line = lines[index]
      if (!line.trim()) {
        index++
        continue
      }
      const fence = line.match(/^ {0,3}(`{3,}|~{3,})[^`~]*$/)
      if (fence) {
        const code = [],
          closing = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',}\\s*$')
        index++
        while (index < lines.length && !closing.test(lines[index])) code.push(lines[index++])
        if (index < lines.length) index++
        out.push('<pre><code>' + escHtml(code.join('\n')) + '</code></pre>')
        continue
      }
      const heading = line.match(/^ {0,3}#{1,6}\s+(.*)$/)
      if (heading) {
        out.push('<h3>' + inlineText(heading[1]) + '</h3>')
        index++
        continue
      }
      if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        out.push('<hr>')
        index++
        continue
      }
      if (/^ {0,3}>/.test(line)) {
        const quote = []
        while (index < lines.length && /^ {0,3}>/.test(lines[index]))
          quote.push(lines[index++].replace(/^ {0,3}>\s?/, ''))
        out.push('<blockquote>' + renderBlocks(quote) + '</blockquote>')
        continue
      }
      const item = listItem(line)
      if (item) {
        if (options.readable && inlineNumberedItems(line).length) {
          out.push(readableParagraph(line))
          index++
          continue
        }
        const start = item.type === 'ol' && item.start !== 1 ? ' start="' + item.start + '"' : ''
        out.push('<' + item.type + start + '>')
        while (index < lines.length) {
          const next = listItem(lines[index])
          if (!next || next.type !== item.type) break
          const indent = lines[index].length - next.content.length,
            content = [next.content]
          index++
          for (;;) {
            let following = index
            while (following < lines.length && !lines[following].trim()) following++
            const continuation = lines[following]
            if (continuation === undefined) break
            // 缩进的段落、嵌套列表和代码仍属于当前条目。
            if (continuation.startsWith(' '.repeat(indent))) {
              if (following > index) content.push('')
              index = following
              content.push(lines[index++].slice(indent))
              continue
            }
            // 空行分隔的同类条目仍保留在同一个列表中。
            if (following > index && listItem(continuation)?.type === item.type) index = following
            break
          }
          out.push('<li>' + (content.length === 1 ? inlineText(content[0]) : renderBlocks(content, options)) + '</li>')
        }
        out.push('</' + item.type + '>')
        continue
      }
      const paragraph = [line]
      index++
      while (index < lines.length && lines[index].trim() && !blockStart(lines[index]))
        paragraph.push(lines[index++])
      out.push(
        options.readable && paragraph.length === 1
          ? readableParagraph(paragraph[0])
          : '<p>' + paragraph.map(inlineText).join('<br>') + '</p>',
      )
    }
    return out.join('\n')
  }

  function toHtml(value, options = {}) {
    return renderBlocks(normalizeText(value).split('\n'), options)
  }
  window.TutorMd = { toHtml, inlineText, normalizeText }
})()
