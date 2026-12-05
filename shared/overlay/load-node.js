// Node 端加载 Rustack 的 wasm32 构建产物（npm run build:wasm 生成）。
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const RUSTACK_WASM = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..',
  'rustack', 'target', 'wasm32-unknown-unknown', 'release', 'rustack.wasm',
)

let compiled
export function loadRustack(path = process.env.RUSTACK_WASM ?? RUSTACK_WASM) {
  compiled ??= readFile(path)
    .then((bytes) => WebAssembly.compile(bytes))
    .catch((error) => {
      compiled = undefined
      throw new Error(`无法加载 Rustack wasm（${path}），请先运行 npm run build:wasm。`, { cause: error })
    })
  return compiled
}
