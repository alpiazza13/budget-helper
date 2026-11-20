// Dependency rule (ARCHITECTURE §2), enforced with `no-restricted-imports` per workspace package.
// Kept separate from eslint.config.js so scripts/eslint-boundaries.test.ts can exercise it directly.
// Cross-package *relative* imports are already a type error: each package's tsconfig has rootDir "src".
import { builtinModules } from 'node:module';

const WORKSPACE = ['contracts', 'domain', 'app-services', 'adapters', 'api-client', 'api', 'web', 'infra', 'scripts'];

/** Which workspace packages each package may import. Everything else under @budget-helper/* is forbidden. */
const ALLOWED = {
  'packages/contracts': [],
  'packages/domain': ['contracts'],
  'packages/app-services': ['contracts', 'domain'],
  'packages/adapters': ['contracts', 'domain', 'app-services'],
  'packages/api-client': [],
  'apps/api': ['contracts', 'domain', 'app-services', 'adapters', 'api-client'],
  'apps/web': ['contracts', 'domain', 'api-client'],
  infra: ['contracts', 'adapters'],
  scripts: ['contracts', 'domain', 'app-services', 'adapters'],
};

/** Packages that must stay pure: no Node built-ins, no I/O clients, no ambient I/O globals. */
const PURE = new Set(['packages/contracts', 'packages/domain']);

const NODE_BUILTINS = [
  ...new Set(builtinModules.filter((m) => !m.startsWith('_')).map((m) => m.replace(/^node:/, ''))),
];
const IO_PACKAGES = ['@aws-sdk/*', '@googleapis/*', 'googleapis', 'google-auth-library', 'pino', 'hono', 'hono/*'];

/** @returns {import('eslint').Linter.Config[]} */
export function boundaryConfigs() {
  return Object.entries(ALLOWED).map(([dir, allowed]) => {
    const self = dir.split('/').at(-1);
    const forbidden = WORKSPACE.filter((p) => p !== self && !allowed.includes(p));
    const patterns = [
      {
        group: forbidden.flatMap((p) => [`@budget-helper/${p}`, `@budget-helper/${p}/*`]),
        message: `${dir} may only import ${allowed.length ? allowed.map((p) => `@budget-helper/${p}`).join(', ') : 'no workspace packages'} (dependency rule, ARCHITECTURE §2).`,
      },
      {
        group: ['@budget-helper/*/*'],
        message: 'Import workspace packages through their entry point, not deep paths.',
      },
    ].filter((p) => p.group.length > 0);

    const config = {
      name: `boundaries/${dir}`,
      files: [`${dir}/**/*.{ts,tsx,js,mjs}`],
      rules: { 'no-restricted-imports': ['error', { patterns }] },
    };

    if (PURE.has(dir)) {
      patterns.push(
        {
          group: ['node:*', ...NODE_BUILTINS, ...NODE_BUILTINS.map((m) => `${m}/*`)],
          message: `${dir} is pure: no Node built-ins / I/O.`,
        },
        { group: IO_PACKAGES, message: `${dir} is pure: I/O clients belong in packages/adapters.` },
      );
      config.rules['no-restricted-globals'] = [
        'error',
        ...['fetch', 'process', 'require', 'XMLHttpRequest', 'WebSocket', 'Buffer'].map((name) => ({
          name,
          message: `${dir} is pure: no I/O or process access.`,
        })),
      ];
    }
    return config;
  });
}
