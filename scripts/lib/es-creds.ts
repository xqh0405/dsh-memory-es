/**
 * 运维脚本共用的 ES 凭据与客户端（从 `promote-team.ts` 抽出）。
 *
 * 凭据来源优先级：
 *   1. 环境变量 `MEM_USERNAME` / `MEM_PASSWORD`（推荐，任何机器都能跑）；
 *   2. 兼容旧路径 `.chat-inspect/creds/<uid>.env`（2026-11-23 实测该目录已不存在，
 *      所以文件缺失只报可操作的提示，不再抛裸的 ENOENT）。
 *
 * 连接地址与 CA 只走环境变量：本仓库是公开的，不能把内网地址与家目录写死。
 *   本机用法：export MEM_ES_URL=... MEM_ES_CA=... MEM_USERNAME=... MEM_PASSWORD=...
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createEsClient } from '../../src/es/http.ts'
import type { EsClient } from '../../src/es/http.ts'

const ES_URL = process.env.MEM_ES_URL ?? 'https://127.0.0.1:9200'
const CA = process.env.MEM_ES_CA ?? join(homedir(), '.dsh', 'certs', 'es-ca.crt')

/** 读凭据：环境变量优先，其次旧的 creds 文件（文件缺失时给可操作提示） */
export function loadCreds(uid: string): { username: string; password: string } {
  const envUser = (process.env.MEM_USERNAME ?? '').trim()
  const envPass = (process.env.MEM_PASSWORD ?? '').trim()
  if (envUser && envPass) return { username: envUser, password: envPass }

  const file = new URL(`../../.chat-inspect/creds/${uid}.env`, import.meta.url)
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    throw new Error(
      `读不到 ${uid} 的 ES 凭据：请 export MEM_USERNAME=<ES 账号> MEM_PASSWORD=<密码>（推荐），` +
        `或恢复 .chat-inspect/creds/${uid}.env（该文件不入库）`,
    )
  }
  const get = (k: string): string => (raw.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1] ?? '').trim()
  const username = get('MEM_USERNAME')
  const password = get('MEM_PASSWORD')
  if (!username || !password) throw new Error(`creds/${uid}.env 缺 MEM_USERNAME/MEM_PASSWORD`)
  return { username, password }
}

const clientCache = new Map<string, EsClient>()

/** 按用户取 ES 客户端（同进程内复用） */
export function clientFor(uid: string): EsClient {
  const hit = clientCache.get(uid)
  if (hit) return hit
  const creds = loadCreds(uid)
  const client = createEsClient({
    url: ES_URL,
    caCertPath: CA,
    username: creds.username,
    password: creds.password,
    requestTimeoutMs: 20_000,
  })
  clientCache.set(uid, client)
  return client
}
