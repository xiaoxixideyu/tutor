export const ESCAPED_LESSON =
  '接下来练交流里很关键的一步：**接住对方的话，再追问**。\\n\\n' +
  "一个简单结构是：\\n1. **回应对方信息**：That sounds busy. / That's nice! / Really?" +
  '\\n2. **补一句与自己有关的情况**：I also changed jobs last year. / I usually work late on Fridays.' +
  '\\n3. **问一个具体追问**：What do you like most about your new team? / How long is your commute?' +
  '\\n\\n注意：追问要接住对方说的内容，不能只重复 “How about you?”。' +
  "\\n\\n练习：同事对你说：\\n> “I started a new job last month. It's busy, but I like my team.”" +
  '\\n\\n请写 3 句英语回复：\\n- 第 1 句：回应同事的新工作；' +
  '\\n- 第 2 句：补充一个与你自己的学习、工作或生活有关的细节；' +
  '\\n- 第 3 句：针对同事的新工作提一个具体问句。'

export const LEGACY_FEEDBACK =
  '作答正确识别了排行榜应使用 ZSET，并以用户 ID 作为 member、积分作为 score，也提到了为键设置过期时间，整体方向合理。但仍有关键缺陷：' +
  '1) 取前 100 名应使用 ZREVRANGE key 0 99（Redis 6.2+ 也可写 ZRANGE key 0 99 REV），仅写“zrang 那个命令保留前 100 名”表述不准确；' +
  '2) 增分应明确使用 ZINCRBY key increment userId，而不是通过 Cache-Aside 的“先查缓存、查数据库、加分、再写缓存”实现排行榜积分，后者会引入并发覆盖和数据源不一致问题，排行榜宜以 ZINCRBY 为核心更新路径；' +
  '3) 题目要求“更新积分与设置过期时间”不被意外拆开。Pipeline 只能减少往返，并不保证原子性，若两个命令之间连接中断，可能只完成其中一步，应使用 MULTI/EXEC 事务或 Lua 脚本，将 ZINCRBY 与 EXPIRE（或条件式设置 TTL）作为一个原子操作执行；' +
  '4) 缺少数据结构取舍说明，例如 ZSET 额外维护排序结构、内存和更新成本，相比 Set 更适合按分数排名。Cache-Aside 的短 TTL 方案与排行榜本身的键设计关系未说明清楚。' +
  '建议给出 ZINCRBY、ZREVRANGE 的具体命令，以及“Lua/MULTI 内完成 ZINCRBY + EXPIRE”的方案，并解释为何不单独使用 Pipeline 保证原子性。'

export const STRUCTURED_FEEDBACK = [
  '你选对了排行榜的数据结构，但取榜命令、积分更新与过期设置仍需完善。',
  '### 做得好的地方',
  '- **数据结构方向正确**：使用 `ZSET`，以用户 ID 作为 `member`、积分作为 `score`，并考虑了键的过期时间。',
  '### 优先修正',
  '1. **先保证原子性**：`Pipeline` 只能减少网络往返。连接中断时，更新积分与设置过期时间可能只执行一步；应使用 `MULTI/EXEC` 或 Lua 将两步作为一个原子操作执行。',
  '2. **使用原子的增分命令**：应使用 `ZINCRBY key increment userId`。通过 Cache-Aside 先读再写会带来并发覆盖和数据源不一致。',
  '3. **写出准确的取榜命令**：前 100 名使用 `ZREVRANGE key 0 99`；Redis 6.2+ 也可使用 `ZRANGE key 0 99 REV`。',
  '4. **补充结构取舍与 TTL 设计**：`ZSET` 需要额外的排序结构、内存和更新成本，但比 `Set` 更适合按分数排名。还需说明 Cache-Aside 的短 TTL 与排行榜键的关系。',
  '### 下一步',
  '补全“增分 → 设置过期 → 取前 100 名”的具体命令，并解释事务为何能避免只执行其中一步。示例中的 TTL 表示距最近一次更新的有效期。',
  '```redis\nMULTI\nZINCRBY leaderboard 10 user-42\nEXPIRE leaderboard 86400\nEXEC\nZREVRANGE leaderboard 0 99 WITHSCORES\n```',
].join('\n\n')
