import { CatalogError, readCatalogSource } from './catalog.js';
import type { Settings } from './settings.js';

/** Called only for an uninitialized database. Explicit catalog paths must always resolve. */
export function initialCatalog(settings: Settings): Record<string, unknown> {
  if (settings.initialEnvironment) {
    return {
      version: 1,
      environment: settings.initialEnvironment,
      network: { allowedHosts: settings.hostCeiling },
      checks: [],
    };
  }
  const { raw, issues } = readCatalogSource(settings.catalogPath, settings.overlayPath);
  if (issues.some(issue => issue.severity === 'error')) throw new CatalogError(issues);
  return raw as Record<string, unknown>;
}
