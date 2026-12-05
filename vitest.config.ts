import type { UserConfig } from 'vitest/config'
// `threads` avoids the Windows `spawn EPERM` failure of the default forks pool.
// `preserveSymlinks` keeps pnpm's junctions from being inlined as linked packages: without it Vitest inlines `react`
// while `react-dom` still requires the CJS copy, so every hook renders with a null dispatcher.
export default { resolve: { preserveSymlinks: true }, test: { pool: 'threads', include: ['tests/**/*.spec.{ts,tsx}'] } } satisfies UserConfig
