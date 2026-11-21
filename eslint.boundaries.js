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

/**
 * Packages that do no I/O: no Node built-ins, no I/O clients, no ambient I/O globals, no dynamic import().
 * contracts and domain are pure; app-services orchestrates through port interfaces; adapters do the I/O.
 */
const NO_IO = new Set(['packages/contracts', 'packages/domain', 'packages/app-services']);

const NODE_BUILTINS = [
  ...new Set(builtinModules.filter((m) => !m.startsWith('_')).map((m) => m.replace(/^node:/, ''))),
];
const IO_PACKAGES = ['@aws-sdk/*', '@googleapis/*', 'googleapis', 'google-auth-library', 'pino', 'hono', 'hono/*'];
const IO_GLOBALS = ['fetch', 'process', 'require', 'XMLHttpRequest', 'WebSocket', 'Buffer'];
const GLOBAL_OBJECTS = ['globalThis', 'window', 'self', 'global'];

/** @returns {import('eslint').Linter.Config[]} */
export function boundaryConfigs() {
  return Object.entries(ALLOWED).map(([dir, allowed]) => {
    const self = dir.split('/').at(-1);
    const forbidden = WORKSPACE.filter((p) => p !== self && !allowed.includes(p));
    const allowedText = allowed.length ? allowed.map((p) => `@budget-helper/${p}`).join(', ') : 'no workspace packages';
    const patterns = [
      {
        group: forbidden.flatMap((p) => [`@budget-helper/${p}`, `@budget-helper/${p}/*`]),
        message: `${dir} may only import ${allowedText} (dependency rule, ARCHITECTURE §2).`,
      },
      {
        group: ['@budget-helper/*/*'],
        message: 'Import workspace packages through their entry point, not deep paths.',
      },
    ].filter((p) => p.group.length > 0);

    /** @type {Record<string, import('eslint').Linter.RuleEntry>} */
    const rules = {};
    /** Exact module names. Built-ins must not be gitignore-style patterns: Node's `domain` would match @budget-helper/domain. */
    const paths = [];

    if (NO_IO.has(dir)) {
      const message = `${dir} does no I/O (I/O belongs in packages/adapters).`;
      paths.push(...NODE_BUILTINS.map((name) => ({ name, message })));
      patterns.push({ group: ['node:*'], message }, { group: IO_PACKAGES, message });
      rules['no-restricted-globals'] = ['error', ...IO_GLOBALS.map((name) => ({ name, message }))];
      rules['no-restricted-properties'] = [
        'error',
        ...GLOBAL_OBJECTS.flatMap((object) => IO_GLOBALS.map((property) => ({ object, property, message }))),
      ];
      rules['no-restricted-syntax'] = ['error', { selector: 'ImportExpression', message: `${message} No import().` }];
    }

    rules['no-restricted-imports'] = ['error', { paths, patterns }];
    return { name: `boundaries/${dir}`, files: [`${dir}/**/*.{ts,tsx,js,mjs}`], rules };
  });
}
