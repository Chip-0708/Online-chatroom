// 浏览器与 Node 通用的最小事件分发器。
export class Emitter {
  #listeners = new Map()

  on(type, listener) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set())
    this.#listeners.get(type).add(listener)
    return this
  }

  off(type, listener) {
    this.#listeners.get(type)?.delete(listener)
    return this
  }

  once(type, listener) {
    const wrapped = (...args) => {
      this.off(type, wrapped)
      listener(...args)
    }
    return this.on(type, wrapped)
  }

  /** 是否有监听者；用于跳过只为监听者准备的计算。 */
  has(type) {
    return (this.#listeners.get(type)?.size ?? 0) > 0
  }

  emit(type, ...args) {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(...args)
  }
}
