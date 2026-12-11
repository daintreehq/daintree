// Type surface for format-source.mjs so the type-checked suites can import it.

/**
 * `source` as `npm run format` would write it at `filePath` (absolute, or relative to the repo
 * root). A path matched by `.prettierignore` comes back unchanged.
 */
export function formatSource(filePath: string, source: string): string;
