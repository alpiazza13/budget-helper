import { readdirSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

// One Vitest project per workspace package; tests live next to the code (*.test.ts).
// `tsc -b` emits compiled tests into dist/, which must not run a second time.
const dirs = (parent: string) =>
  readdirSync(parent, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => `${parent}/${d.name}`);

export default defineConfig({
  test: {
    projects: [...dirs('packages'), ...dirs('apps'), 'infra', 'scripts'].map((root) => ({
      extends: true,
      test: { root, name: root, exclude: [...configDefaults.exclude, '**/dist/**'] },
    })),
  },
});
