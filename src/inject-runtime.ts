/**
 * 阶段 51：注入缓存失效的跨入口把手。
 *
 * 缓存实例在 `index.ts` 的 recall-inject effect 闭包里，而面板的写路由在
 * `panel/index.js`（同一个包的两个入口）。两边都要让「同一 query 的注入结果」
 * 在状态变更后立刻失效，又不能互相 import。
 *
 * 与 `update-runtime.ts` 同一做法：模块级注册表，主插件注册失效实现，
 * 面板通过 `../lib/inject-runtime.js` 调同一个函数——Node 的 ESM 缓存按 URL
 * 命中，两边看到的是同一份状态。用 Set 而不是单个槽位，热重载重叠时各自摘除自己。
 */

const invalidators = new Set<(reason: string) => void>()

/**
 * 注册一个失效实现，返回卸载函数。
 *
 * 用 Set 而不是单个槽位：热重载/多实例时新旧 effect 可能短暂重叠，
 * 各自注册、各自摘除才不会互相覆盖（返回的函数只删自己那一个）。
 */
export function registerInjectInvalidator(fn: (reason: string) => void): () => void {
  invalidators.add(fn)
  return () => {
    invalidators.delete(fn)
  }
}

/**
 * 统一失效入口：任何让记忆读路径结果变化的写入都调这里，不要各自清缓存。
 *
 * 没有注入缓存（`recallInject.enabled=false`）或单元测试未装配主插件时是安全空操作；
 * 清理失败也不能反过来弄坏写入者的成功回执。
 */
export function invalidateInjectCache(reason: string): void {
  for (const fn of invalidators) {
    try {
      fn(reason)
    } catch {
      /* 缓存只是加速层；清不掉最多多一次检索，不能让写入流程失败 */
    }
  }
}
