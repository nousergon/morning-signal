/** What `npm run check` runs, in this order. It stops at the first that fails. */
import { spawnSync } from 'node:child_process';

const CHECKS = ['biome ci .', 'tsc', 'node --test "test/**/*.test.ts"', 'npm run --silent build'];

for (const check of CHECKS) {
  // npm puts the packages' own programs on the path.
  const { status } = spawnSync(check, { shell: true, stdio: 'inherit' });
  if (status !== 0) process.exit(status ?? 1);
}
