import { readdirSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

// One Vitest project per workspace package; tests live next to the code (*.test.ts).
// `tsc -b` emits compiled tests into dist/, which must not run a second time.
const dirs = (parent: string) =>
  readdirSync(parent, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => `${parent}/${d.name}`);

// Live tests (`*.live.test.ts`) call real Google APIs: only `pnpm test:live` runs them (vitest.live.config.ts).
const base = { exclude: [...configDefaults.exclude, '**/dist/**', '**/*.live.test.ts'] };

// Domain dates must resolve in America/New_York whatever the host time zone is. The domain tests run twice, in
// host zones where the local date differs from New York's for most of the day, so any accidental use of
// host-local time (getDate(), toLocaleDateString(), ...) fails: UTC+14 without DST, and Lord Howe (UTC+10:30,
// +11 in its summer) whose half-hour DST shift falls on different dates than New York's.
const HOST_TIME_ZONES: Partial<Record<string, string[]>> = {
  'packages/domain': ['Pacific/Kiritimati', 'Australia/Lord_Howe'],
};

// The web app's tests render React components in a simulated browser (jsdom), with the fake API (MSW) set up once.
const BROWSER_PROJECTS: Partial<Record<string, { environment: string; setupFiles: string[] }>> = {
  'apps/web': { environment: 'jsdom', setupFiles: ['./src/test/setup.ts'] },
};

export default defineConfig({
  test: {
    globalSetup: ['./scripts/vitest-global-setup.ts'],
    projects: [...dirs('packages'), ...dirs('apps'), 'infra', 'scripts'].flatMap((root) => {
      const zones = HOST_TIME_ZONES[root];
      const browser = BROWSER_PROJECTS[root];
      if (browser) return [{ extends: true, test: { ...base, ...browser, root, name: root } }];
      if (!zones) return [{ extends: true, test: { ...base, root, name: root } }];
      return zones.map((TZ) => ({ extends: true, test: { ...base, root, name: `${root} (TZ=${TZ})`, env: { TZ } } }));
    }),
  },
});
