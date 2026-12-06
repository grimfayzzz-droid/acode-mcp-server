import type { AppConfig } from '../types/index.js';

/** Public origin used for shareable seeker links. */
export function seekerBaseUrl(config: AppConfig): string {
  if (config.publicBaseUrl.length > 0) {
    return config.publicBaseUrl.replace(/\/+$/, '');
  }
  const host = config.host === '0.0.0.0' || config.host === '::'
    ? '127.0.0.1'
    : config.host.includes(':') ? `[${config.host}]` : config.host;
  return `http://${host}:${config.port}`;
}

export function seekerShareUrl(config: AppConfig, token: string): string {
  return `${seekerBaseUrl(config)}/seeker/${encodeURIComponent(token)}`;
}

export function seekerEditUrl(config: AppConfig, token: string, editKey: string): string {
  return `${seekerShareUrl(config, token)}/edit?key=${encodeURIComponent(editKey)}`;
}

export function seekerMapsUrl(latitude: number, longitude: number): string {
  return `https://www.google.com/maps?q=${latitude},${longitude}`;
}

export function seekerMapsSearchUrl(address: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}
