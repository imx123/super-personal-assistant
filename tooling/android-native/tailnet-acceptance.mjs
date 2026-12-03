import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from '../../node_modules/typescript/lib/typescript.js'

const sourceRoot = new URL('../../src/', import.meta.url).href
const script = new URL('./tailnet-acceptance.mts', import.meta.url).href
registerHooks({
  load(url, context, next) {
    if (url !== script && !(url.startsWith(sourceRoot) && url.endsWith('.ts'))) return next(url, context)
    const fileName = fileURLToPath(url)
    const source = ts.transpileModule(readFileSync(fileName, 'utf8'), {
      fileName,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
    return { format: 'module', source, shortCircuit: true }
  },
})

await import('./tailnet-acceptance.mts')
