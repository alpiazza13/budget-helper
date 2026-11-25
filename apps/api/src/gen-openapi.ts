/** `pnpm gen:openapi`: rewrite packages/api-client/src/generated/{openapi.json,schema.ts} from the route definitions. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { GENERATED_DIR, SPEC_FILE, TYPES_FILE, generateContractFiles } from './openapi-files.js';

const { spec, types } = await generateContractFiles();
mkdirSync(GENERATED_DIR, { recursive: true });
writeFileSync(SPEC_FILE, spec);
writeFileSync(TYPES_FILE, types);
for (const f of [SPEC_FILE, TYPES_FILE]) console.log(`wrote ${relative(process.cwd(), f)}`);
