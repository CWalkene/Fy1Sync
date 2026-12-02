import { spawn } from 'node:child_process'
import { access, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const version = '0.2.105'
const tool = fileURLToPath(new URL('../.tools/wasm-bindgen/bin/wasm-bindgen' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url))
function run(command, args, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', shell: false, windowsHide: true })
    let output = ''
    if (capture) child.stdout.on('data', (chunk) => { output += chunk })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve(output.trim()) : reject(new Error(command + ' failed: ' + (signal ?? code))))
  })
}
async function newestMtime(entry) {
  const info = await stat(entry)
  if (!info.isDirectory()) return info.mtimeMs
  let newest = info.mtimeMs
  for (const child of await readdir(entry, { withFileTypes: true })) {
    const candidate = await newestMtime(path.join(entry, child.name))
    if (candidate > newest) newest = candidate
  }
  return newest
}
async function isWasmUpToDate() {
  if (process.env.STREAM_SYNC_FORCE_WASM === '1' || process.argv.includes('--force')) return false
  const outputs = [
    path.join(root, 'src', 'wasm', 'pkg', 'stream_syncer_wasm.js'),
    path.join(root, 'src', 'wasm', 'pkg', 'stream_syncer_wasm_bg.wasm'),
  ]
  const inputs = [
    path.join(root, 'Cargo.toml'),
    path.join(root, 'Cargo.lock'),
    path.join(root, 'crates', 'core'),
    path.join(root, 'crates', 'wasm'),
  ]
  try {
    let oldestOutput = Infinity
    for (const file of outputs) {
      const mtime = (await stat(file)).mtimeMs
      if (mtime < oldestOutput) oldestOutput = mtime
    }
    for (const input of inputs) {
      if (await newestMtime(input) > oldestOutput) return false
    }
    return true
  } catch {
    return false
  }
}
let pending
export function buildWasm() {
  return pending ??= (async () => {
    if (await isWasmUpToDate()) return
    try { await access(tool) } catch {
      await run('cargo', ['install', '--root', '.tools/wasm-bindgen', 'wasm-bindgen-cli', '--version', '=' + version, '--locked'])
    }
    const actualVersion = await run(tool, ['--version'], true)
    if (actualVersion !== 'wasm-bindgen ' + version) throw new Error('Expected wasm-bindgen ' + version + ', got ' + actualVersion)
    await run('cargo', ['build', '-p', 'stream-syncer-wasm', '--target', 'wasm32-unknown-unknown', '--release', '--locked'])
    await run(tool, ['--target', 'web', '--out-dir', 'src/wasm/pkg', '--out-name', 'stream_syncer_wasm', 'target/wasm32-unknown-unknown/release/stream_syncer_wasm.wasm'])
  })()
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildWasm()
