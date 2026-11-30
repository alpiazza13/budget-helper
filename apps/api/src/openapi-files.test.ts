import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SPEC_FILE, TYPES_FILE, generateContractFiles } from './openapi-files.js';

describe('generated API contract (packages/api-client/src/generated)', () => {
  it('is up to date: run `pnpm gen:openapi` and commit the result if this fails', async () => {
    const { spec, types } = await generateContractFiles();
    expect(existsSync(SPEC_FILE) && readFileSync(SPEC_FILE, 'utf8') === spec, 'openapi.json is stale').toBe(true);
    expect(existsSync(TYPES_FILE) && readFileSync(TYPES_FILE, 'utf8') === types, 'schema.ts is stale').toBe(true);
  });

  it('documents the public routes and leaves out test-only and dev-only ones', async () => {
    const doc = JSON.parse((await generateContractFiles()).spec) as {
      paths: Record<string, unknown>;
      components: { securitySchemes: Record<string, unknown>; schemas: Record<string, unknown> };
    };
    expect(Object.keys(doc.paths).sort()).toEqual([
      '/api/auth/google/callback',
      '/api/auth/google/start',
      '/api/auth/logout',
      '/api/emails',
      '/api/emails/{messageId}',
      '/api/emails/{messageId}/dismiss',
      '/api/emails/{messageId}/raw',
      '/api/emails/{messageId}/suggestion',
      '/api/health',
      '/api/me',
      '/api/meta/tabs',
      '/api/rules',
      '/api/rules/versions',
      '/api/suggestions',
      '/api/suggestions/{id}',
      '/api/suggestions/{id}/answer-partner',
      '/api/suggestions/{id}/approve',
      '/api/suggestions/{id}/ask-partner',
      '/api/suggestions/{id}/candidates',
      '/api/suggestions/{id}/pick-row',
      '/api/suggestions/{id}/reject',
      '/api/suggestions/{id}/retry',
      '/api/sync',
      '/api/sync/status',
    ]);
    expect(doc.components.securitySchemes).toHaveProperty('session');
    expect(Object.keys(doc.components.schemas)).toEqual(
      expect.arrayContaining(['ApiError', 'Me', 'Health', 'Suggestion', 'SuggestionPage', 'SourceEmail', 'SyncStatus']),
    );
  });
});
