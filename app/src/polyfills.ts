// 老手机兼容补丁 —— 必须在任何依赖之前执行（main.tsx 第一行 import）。
//
// 为什么要这些：
//   pdf.js 4.x 在 worker 里调用 Promise.withResolvers（Chrome 119+ / Safari 17.4+ 才有），
//   老一点的机器上这行会抛错，而 pdf.js 的 worker 出错是异步的 ——
//   主线程等不到 resolve 也等不到 reject，界面就永远停在「正在打开…」。
//   foliate-js 同理会用到 structuredClone / Array.at 之类的新 API。
//   这里按「缺什么补什么」兜一层，缺 API 的手机至少能跑起来而不是静默挂死。

type AnyObj = Record<string, any>
const g = globalThis as AnyObj

// Promise.withResolvers —— pdf.js 4.x 的硬依赖
if (typeof g.Promise.withResolvers !== 'function') {
  g.Promise.withResolvers = function withResolvers<T>() {
    let resolve!: (v: T | PromiseLike<T>) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }
}

// structuredClone —— 老 Safari 没有；阅读台只在传纯数据，JSON 往返够用
if (typeof g.structuredClone !== 'function') {
  g.structuredClone = (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))
}

// Array.prototype.at / String.prototype.at（iOS 15.4 / Chrome 92 之前没有）
if (typeof Array.prototype.at !== 'function') {
  Object.defineProperty(Array.prototype, 'at', {
    value: function at(this: any[], n: number) {
      const len = this.length >>> 0
      let i = Math.trunc(n) || 0
      if (i < 0) i += len
      return i < 0 || i >= len ? undefined : this[i]
    },
    writable: true, configurable: true,
  })
}
if (typeof String.prototype.at !== 'function') {
  Object.defineProperty(String.prototype, 'at', {
    value: function at(this: string, n: number) {
      const s = String(this)
      let i = Math.trunc(n) || 0
      if (i < 0) i += s.length
      return i < 0 || i >= s.length ? undefined : s.charAt(i)
    },
    writable: true, configurable: true,
  })
}

// Object.hasOwn（Safari 15.4 / Chrome 93）
if (typeof g.Object.hasOwn !== 'function') {
  g.Object.hasOwn = (o: object, k: PropertyKey) => Object.prototype.hasOwnProperty.call(o, k)
}

// String.prototype.replaceAll（Safari 13.1 / Chrome 85）
if (typeof String.prototype.replaceAll !== 'function') {
  Object.defineProperty(String.prototype, 'replaceAll', {
    value: function replaceAll(this: string, find: any, rep: any) {
      const s = String(this)
      if (find instanceof RegExp) {
        if (!find.global) throw new TypeError('replaceAll must be called with a global RegExp')
        return s.replace(find, rep)
      }
      return s.split(String(find)).join(typeof rep === 'function' ? rep(String(find)) : String(rep))
    },
    writable: true, configurable: true,
  })
}

// crypto.randomUUID（Safari 15.4）—— pdf.js 生成 docId 用
try {
  if (g.crypto && typeof g.crypto.randomUUID !== 'function' && typeof g.crypto.getRandomValues === 'function') {
    g.crypto.randomUUID = () => {
      const b = new Uint8Array(16)
      g.crypto.getRandomValues(b)
      b[6] = (b[6] & 0x0f) | 0x40
      b[8] = (b[8] & 0x3f) | 0x80
      const h = Array.from(b, (x: number) => x.toString(16).padStart(2, '0'))
      return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10, 16).join('')}`
    }
  }
} catch { /* 非安全上下文（http 局域网）下 crypto 可能不完整，pdf.js 有自增兜底 */ }

// AbortSignal.timeout（Chrome 103 / Safari 16）—— pdf.js 网络层超时用
try {
  if (g.AbortSignal && typeof g.AbortSignal.timeout !== 'function') {
    g.AbortSignal.timeout = (ms: number) => {
      const c = new AbortController()
      setTimeout(() => c.abort(new Error('TimeoutError')), ms)
      return c.signal
    }
  }
} catch { /* ignore */ }

// WeakRef / FinalizationRegistry —— foliate 用它做章节缓存清理，缺了会直接报错
if (typeof g.WeakRef !== 'function') {
  g.WeakRef = class WeakRef<T extends object> {
    private _v: T
    constructor(v: T) { this._v = v }
    deref() { return this._v }
  }
}
if (typeof g.FinalizationRegistry !== 'function') {
  g.FinalizationRegistry = class FinalizationRegistry {
    register() { /* 不支持时不做回收，缓存常驻 */ }
    unregister() { /* noop */ }
  }
}

// ResizeObserver（iOS 13.4 / Chrome 64）—— foliate 分页器按容器尺寸重排
if (typeof g.ResizeObserver !== 'function') {
  g.ResizeObserver = class ResizeObserver {
    private cb: (entries: any[], ob: any) => void
    private els: Element[] = []
    private onWin = () => this.flush()
    constructor(cb: (entries: any[], ob: any) => void) { this.cb = cb; window.addEventListener('resize', this.onWin) }
    private flush() {
      const entries = this.els.map(el => ({ target: el, contentRect: el.getBoundingClientRect() }))
      if (entries.length) this.cb(entries, this)
    }
    observe(el: Element) { this.els.push(el); this.flush() }
    unobserve(el: Element) { this.els = this.els.filter(x => x !== el) }
    disconnect() { this.els = []; window.removeEventListener('resize', this.onWin) }
  }
}

// requestIdleCallback（Safari 15.4 之前没有）
if (typeof g.requestIdleCallback !== 'function') {
  g.requestIdleCallback = (cb: (d: any) => void) =>
    setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 16 }), 1) as unknown as number
  g.cancelIdleCallback = (id: number) => clearTimeout(id)
}

export {}
