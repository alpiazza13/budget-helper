import { describe, expect, it } from 'vitest';
import { createDynamoClient, dynamoOptions, isLocalEndpoint } from './aws.js';

describe('dynamoOptions', () => {
  it('uses the local endpoint and ignores the profile when DYNAMODB_ENDPOINT is set', () => {
    expect(
      dynamoOptions({ AWS_REGION: 'us-east-1', DYNAMODB_ENDPOINT: 'http://localhost:8000', AWS_PROFILE: 'p' }),
    ).toEqual({ region: 'us-east-1', endpoint: 'http://localhost:8000' });
  });

  it('passes the named profile through against AWS', () => {
    expect(dynamoOptions({ AWS_REGION: 'us-east-1', AWS_PROFILE: 'budget-helper' })).toEqual({
      region: 'us-east-1',
      profile: 'budget-helper',
    });
    expect(dynamoOptions({ AWS_REGION: 'us-east-1' })).toEqual({ region: 'us-east-1' });
  });

  it('gives DynamoDB Local fixed dummy credentials', async () => {
    const client = createDynamoClient({ region: 'us-east-1', endpoint: 'http://localhost:8000' });
    const creds = await client.config.credentials();
    expect(creds.accessKeyId).toBe('local');
    client.destroy();
  });
});

describe('isLocalEndpoint', () => {
  it.each([
    ['http://localhost:8000', true],
    ['http://127.0.0.1:8000', true],
    ['http://[::1]:8000', true],
    ['https://dynamodb.us-east-1.amazonaws.com', false],
    ['http://localhost.example.com', false],
    ['not a url', false],
    [undefined, false],
  ])('%s → %s', (endpoint, expected) => {
    expect(isLocalEndpoint(endpoint)).toBe(expected);
  });
});
