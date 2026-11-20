# ADR-0011: Vite + React SPA instead of Next.js

- Status: accepted
- Date: 2026-11-20

## Context
The frontend is a private app behind a login: no SEO, no public pages.

## Decision
Vite + React + TypeScript SPA, React Router, TanStack Query, served as static files from S3 via CloudFront.

## Alternatives considered
- **Next.js**: server rendering and SEO are useless here, and hosting Next.js on AWS needs OpenNext/Amplify, which adds cost and complexity.

## Consequences
Simple static hosting; all data comes from the API; auth is entirely server-side (cookie).
