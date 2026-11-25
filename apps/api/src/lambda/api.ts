/**
 * API Gateway (HTTP API) handler: a thin wrapper around the app. Config comes from the Lambda environment; reading
 * secrets from SSM is Stage 9. Built once per cold start. Relative config paths resolve against the working directory.
 */
import { handle } from '@hono/aws-lambda';
import { loadLambdaConfig, wireApp } from '../wiring.js';

const { app } = wireApp(loadLambdaConfig(process.env), { baseDir: process.cwd() });

export const handler = handle(app);
