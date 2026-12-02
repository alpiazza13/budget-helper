/**
 * API Gateway (HTTP API) handler: a thin wrapper around the app. Config is the Lambda environment (values CDK derives)
 * plus the SSM parameters under `SSM_PREFIX` `/shared` and `/api` (ADR-0029), read once per cold start; the app is
 * built once per cold start too. Relative config paths resolve against the working directory.
 */
import { loadLambdaEnv } from '@budget-helper/adapters';
import { handle } from '@hono/aws-lambda';
import { loadLambdaConfig, wireApp } from '../wiring.js';

const { app } = wireApp(loadLambdaConfig(await loadLambdaEnv('api', process.env)), { baseDir: process.cwd() });

export const handler = handle(app);
