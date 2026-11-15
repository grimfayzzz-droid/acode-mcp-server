import { readFileSync } from 'node:fs';
import { z } from 'zod';

const packageMetadataSchema = z.object({
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/)
});

let cachedVersion: string | undefined;

/**
 * Reads the release version from the single authoritative source: package.json.
 * The relative URL resolves to the project root from both `src/config` (tsx)
 * and `dist/config` (compiled output).
 */
export function readServiceVersion(): string {
  if (cachedVersion !== undefined) {
    return cachedVersion;
  }

  const packageUrl = new URL('../../package.json', import.meta.url);
  const parsed = packageMetadataSchema.safeParse(JSON.parse(readFileSync(packageUrl, 'utf8')));
  if (!parsed.success) {
    throw new Error('package.json is missing a valid name/version');
  }

  cachedVersion = parsed.data.version;
  return cachedVersion;
}

export const SERVICE_VERSION = readServiceVersion();
