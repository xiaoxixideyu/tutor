import type { ClarificationQuestion } from '../../src/domain/model.ts'

export const CLARIFICATION_QUESTIONS: ClarificationQuestion[] = [
  { id: 'role', prompt: '你的角色或背景？', choices: ['后端开发', '大数据 / 运维', '完全新手'], multiple: false },
  { id: 'focus', prompt: '想重点学习哪些方向？', choices: ['概念与架构', '开发应用', '部署与运维'], multiple: true },
  { id: 'language', prompt: '希望使用哪种语言？', choices: ['Java', 'Python', 'Go', 'Node.js'], multiple: false },
  { id: 'context', prompt: '想解决的具体问题？', choices: [], multiple: false },
]
