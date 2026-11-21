import { resolve } from 'node:path';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
// eslint.boundaries.js is plain JS shared with eslint.config.js.
import { boundaryConfigs } from '../eslint.boundaries.js';

const root = resolve(import.meta.dirname, '..');
const linter = new Linter({ configType: 'flat', cwd: root });
const config: Linter.Config[] = [
  { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } },
  ...boundaryConfigs(),
];

const errors = (file: string, code: string) =>
  linter
    .verify(code, config, resolve(root, file))
    .filter((m) => m.severity === 2)
    .map((m) => m.ruleId);

describe('dependency boundaries', () => {
  it.each([
    ['packages/domain/src/x.ts', "import fs from 'node:fs';"],
    ['packages/domain/src/x.ts', "import { readFile } from 'fs/promises';"],
    ['packages/domain/src/x.ts', "import { x } from '@budget-helper/adapters';"],
    ['packages/domain/src/x.ts', "import { x } from '@budget-helper/app-services';"],
    ['packages/domain/src/x.ts', "import { S3Client } from '@aws-sdk/client-s3';"],
    ['packages/contracts/src/x.ts', "import { x } from '@budget-helper/domain';"],
    ['packages/app-services/src/x.ts', "import { x } from '@budget-helper/adapters';"],
    ['packages/app-services/src/x.ts', "import { DynamoDBClient } from '@aws-sdk/client-dynamodb';"],
    ['packages/app-services/src/x.ts', "import { readFile } from 'node:fs/promises';"],
    ['packages/adapters/src/x.ts', "import { x } from '@budget-helper/api';"],
    ['apps/web/src/x.ts', "import { x } from '@budget-helper/adapters';"],
    ['apps/api/src/x.ts', "import { x } from '@budget-helper/domain/src/money';"],
  ])('%s rejects %s', (file, code) => {
    expect(errors(file, code)).toContain('no-restricted-imports');
  });

  it.each([
    ['packages/domain/src/x.ts', "import { x } from '@budget-helper/contracts'; import { z } from 'zod';"],
    ['packages/app-services/src/x.ts', "import { x } from '@budget-helper/domain';"],
    [
      'packages/adapters/src/x.ts',
      "import { readFile } from 'node:fs/promises'; import { x } from '@budget-helper/app-services';",
    ],
    ['apps/api/src/x.ts', "import { x } from '@budget-helper/adapters';"],
  ])('%s allows %s', (file, code) => {
    expect(errors(file, code)).toEqual([]);
  });

  it('bans I/O globals in domain', () => {
    expect(errors('packages/domain/src/x.ts', "export const f = () => fetch('https://example.com');")).toContain(
      'no-restricted-globals',
    );
    expect(errors('packages/domain/src/x.ts', 'export const e = process.env;')).toContain('no-restricted-globals');
    expect(errors('packages/domain/src/x.ts', 'export const e = globalThis.process.env;')).toContain(
      'no-restricted-properties',
    );
    expect(errors('packages/app-services/src/x.ts', "export const m = () => import('node:fs');")).toContain(
      'no-restricted-syntax',
    );
  });
});
