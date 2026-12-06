import type { AppConfig } from '../types/index.js';
import { seekerBaseUrl } from './seeker-urls.js';

/** Public origin for lab links. Reuses the seeker public-base configuration. */
export function labBaseUrl(config: AppConfig): string {
  return seekerBaseUrl(config);
}

export function labFingerprintUrl(config: AppConfig, token: string): string {
  return `${labBaseUrl(config)}/lab/fp/${encodeURIComponent(token)}`;
}

export function labPhishUrl(config: AppConfig, token: string): string {
  return `${labBaseUrl(config)}/lab/phish/${encodeURIComponent(token)}`;
}
