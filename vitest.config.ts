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
      test: {
        root,
        name: root,
        exclude: [...configDefaults.exclude, '**/dist/**'],
        // Domain dates must resolve in America/New_York whatever the host time zone is. Run the domain tests in
        // UTC+14 so any accidental use of host-local time (getDate(), toLocaleDateString(), ...) fails loudly.
        ...(root === 'packages/domain' ? { env: { TZ: 'Pacific/Kiritimati' } } : {}),
      },
    })),
  },
});
