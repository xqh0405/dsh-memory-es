/**
 * 阶段 53.2：ES 凭据引用（`identity.*Ref`）解析。
 *
 * 宿主把机密放在 `ctx.credentials`（引用名就是 POSIX 环境变量名），配置里只写引用名：
 *  · 服务挂载时以服务为准（服务自己会按 file → env → .env 的顺序回落）；
 *  · 服务未挂载（单测 / 旧宿主 / 精简组合）时回落读 `process.env`；
 *  · 空值一律视为未配置（与宿主凭据 seam 的口径一致）。
 *
 * 只在**每次操作**时解析、不缓存：轮换凭据后下一次请求即生效，无需重启插件。
 * 解析失败/未配置都返回 undefined，由调用方决定报错文案——不要在这里打印引用值。
 *
 * @module dsh-memory-es/credentials
 */

/** 与 @deepseek-ai/dsh-credentials 的 REF_PATTERN 一致 */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface CredentialsServiceLike {
  resolve(ref: string): Promise<{ value?: unknown } | undefined>
  describe?(ref: string): Promise<{ configured?: unknown; source?: unknown; writable?: unknown; masked?: unknown }>
}

export interface CredentialDescription {
  configured: boolean
  source?: string
  writable?: boolean
  masked?: string
}

/** 引用名是否合法（POSIX shell 标识符）；非法名不解析、直接当未配置 */
export function isValidCredentialRef(value: string): boolean {
  return REF_PATTERN.test(value)
}

/** 从 ctx 取凭据服务；缺失/异常都返回 null（不阻塞加载，也不把 get 异常抛出去） */
export function credentialsServiceOf(ctx: unknown): CredentialsServiceLike | null {
  try {
    const service = (ctx as { get?: (name: string) => unknown } | null)?.get?.('credentials')
    if (
      service !== null && typeof service === 'object'
      && (typeof (service as CredentialsServiceLike).resolve === 'function'
        || typeof (service as CredentialsServiceLike).describe === 'function')
    ) {
      return service as CredentialsServiceLike
    }
  } catch {
    /* 取不到服务就按未挂载处理 */
  }
  return null
}

/** 解析一个凭据引用；未配置/非法/空值返回 undefined */
export async function resolveCredentialRef(ctx: unknown, ref: string): Promise<string | undefined> {
  const name = String(ref ?? '').trim()
  if (name === '' || !isValidCredentialRef(name)) return undefined
  const service = credentialsServiceOf(ctx)
  if (service !== null && typeof service.resolve === 'function') {
    const hit = await service.resolve(name)
    const value = hit !== undefined && hit !== null && typeof hit.value === 'string' ? hit.value : ''
    return value !== '' ? value : undefined
  }
  const env = process.env[name]
  return typeof env === 'string' && env !== '' ? env : undefined
}

/** 描述一个凭据引用（已配置/来源/是否可写），绝不返回明文值 */
export async function describeCredentialRef(ctx: unknown, ref: string): Promise<CredentialDescription> {
  const name = String(ref ?? '').trim()
  if (name === '' || !isValidCredentialRef(name)) return { configured: false }
  const service = credentialsServiceOf(ctx)
  if (service !== null && typeof service.describe === 'function') {
    try {
      const info = await service.describe(name)
      return {
        configured: info?.configured === true,
        ...(typeof info?.source === 'string' && info.source !== '' ? { source: info.source } : {}),
        writable: info?.writable === true,
        ...(typeof info?.masked === 'string' && info.masked !== '' ? { masked: info.masked } : {}),
      }
    } catch {
      return { configured: false }
    }
  }
  const env = process.env[name]
  const configured = typeof env === 'string' && env !== ''
  return { configured, ...(configured ? { source: 'env' } : {}), writable: false }
}
