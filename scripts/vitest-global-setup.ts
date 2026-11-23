// Vitest `globalSetup` (vitest.config.ts): runs once per run. Prints the notice for skipped DynamoDB integration tests,
// because Vitest hides console output from skipped files, so packages/adapters/src/dynamo/testing.ts can't print it.
// `DYNAMODB_TESTS=required` (CI) makes those files fail instead; that check lives in testing.ts.
import { testDynamoEndpoint } from '@budget-helper/adapters';

export default async function setup(): Promise<void> {
  // Same localhost-only check as the tests: never probe a remote URL.
  const endpoint = testDynamoEndpoint();
  try {
    await fetch(endpoint, { signal: AbortSignal.timeout(1500) });
  } catch {
    if (process.env.DYNAMODB_TESTS === 'required') return;
    console.warn(
      `\n⚠ DynamoDB Local not reachable at ${endpoint}: DynamoDB integration tests will be SKIPPED.\n` +
        '  Start it with `docker compose up -d` (CI runs them with DYNAMODB_TESTS=required).\n',
    );
  }
}
