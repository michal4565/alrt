/** Writes the catalog JSON Schema (for editors and CI linting) to docs/catalog.schema.json. */
import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { catalogSchema } from '../config/schema.js';

const schema = z.toJSONSchema(catalogSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
schema.$id = 'https://orion-pulse.example.internal/schema/catalog-v1.json';
schema.title = 'Orion Pulse dependency catalog v1';
writeFileSync('docs/catalog.schema.json', JSON.stringify(schema, null, 2) + '\n');
console.log('wrote docs/catalog.schema.json');
