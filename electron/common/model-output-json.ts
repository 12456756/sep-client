/** Native parse errors can echo input. Expose only controlled diagnostics. */
export class ModelOutputJsonError extends SyntaxError {
  readonly code: 'trailing-content' | 'unexpected-end' | 'invalid-syntax'
  readonly position?: number

  constructor(error: SyntaxError) {
    super('Invalid model JSON output')
    this.code = /^Unexpected non-whitespace character after JSON|^Unexpected token .*after JSON/.test(error.message)
      ? 'trailing-content' : /^Unexpected end/.test(error.message) ? 'unexpected-end' : 'invalid-syntax'
    const position = /(?: at position |\(position )(\d+)(?=\s|\)|$)/.exec(error.message)
    if (position) this.position = Number(position[1])
  }

  get hint(): string {
    const detail = this.code === 'trailing-content' ? '完整 JSON 值结束后还有多余字符；只返回该 JSON 值。'
      : this.code === 'unexpected-end' ? 'JSON 提前结束；检查字符串、数组和对象是否完整闭合。'
        : 'JSON 语法错误；检查引号、逗号和括号。'
    return this.position === undefined ? detail : `第 ${this.position + 1} 个字符附近：${detail}`
  }
}

export function parseModelOutputJson(text: string): unknown {
  try { return JSON.parse(text) as unknown }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new ModelOutputJsonError(error)
  }
}
