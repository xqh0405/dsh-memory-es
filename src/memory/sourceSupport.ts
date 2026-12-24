/**
 * 阶段 55：抽取物原文包含校验（E5 / 借用 ADMIT 的「可机验支撑」思想）。
 *
 * 只对**有源文本**的路径生效（autoCapture 的对话 transcript、distill 的原文），
 * 不改变 memory_save 直写路径。检查的是「候选里出现的硬关键值是否在源文本中出现」：
 *  · 含数字、版本号、路径/标识符标点（_ . / : -）或较长的英文词（≥4 字母）；
 *  · 纯中文改写/同义改写不触发（找不到可核验的硬值，不硬判，避免误杀）；
 *  · `off` 关闭；`loose` 只查硬值；`strict` 连 2–3 字母英文词也查。
 *
 * 只返回「未在源文本出现的候选值」，由调用方决定拒收还是留在待审——这里不写库、不抛错。
 *
 * @module dsh-memory-es/memory/sourceSupport
 */

export type SourceSupportMode = 'off' | 'loose' | 'strict'

/** 从文本里抽硬关键值（NFKC + 小写归一去重） */
export function extractKeyValues(text: string, mode: Exclude<SourceSupportMode, 'off'> = 'loose'): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const rawTokens = normalized.match(/[a-z0-9][a-z0-9_.\-/:]*|\/[a-z0-9][a-z0-9_.\-/:]*/g) ?? []
  const out = new Set<string>()
  for (const raw of rawTokens) {
    const token = raw.replace(/^[._\-:]+|[._\-:]+$/g, '')
    if (token.length < 2) continue
    const hasDigit = /\d/.test(token)
    const hasPunct = /[_./:\-]/.test(token)
    const longWord = /^[a-z][a-z0-9]*$/.test(token) && token.length >= 4
    if (mode === 'strict') {
      if (token.length >= 2) out.add(token)
    } else if (hasDigit || hasPunct || longWord) {
      out.add(token)
    }
  }
  return [...out]
}

/** 候选里未在源文本出现的硬关键值；空数组 = 通过（或关闭） */
export function unsupportedKeyValues(
  candidate: string,
  source: string,
  mode: SourceSupportMode = 'loose',
): string[] {
  if (mode === 'off') return []
  const normalizedSource = source.normalize('NFKC').toLowerCase()
  return extractKeyValues(candidate, mode === 'strict' ? 'strict' : 'loose').filter(
    (token) => !containsToken(normalizedSource, token),
  )
}

/** 按 token 边界匹配（避免 `5s` 命中 `15s`、`999` 命中 `1999`） */
function containsToken(source: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(source)
}
