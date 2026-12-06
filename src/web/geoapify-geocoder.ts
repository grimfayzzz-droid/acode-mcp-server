import { lookup } from 'node:dns/promises';
import { isPrivateAddress, type DestinationPolicy } from './destination.js';

export interface GeocodedLocation {
  readonly formattedAddress: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly placeId: string | null;
  readonly types: readonly string[];
  readonly mapUrl: string;
}

const GEOCODE_ENDPOINT = 'https://api.geoapify.com/v1/geocode/search';
const GEOCODE_TIMEOUT_MS = 8000;

export class GeocodingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'GeocodingError';
    this.code = code;
  }
}

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 && text.length <= maxLength ? text : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Bounded, read-only Geoapify Geocoding lookup. The API key stays in server
 * config: it is never returned by tools, logged, or exposed to clients.
 */
export class GeoapifyGeocoder {
  constructor(
    private readonly apiKey: string,
    private readonly destination: DestinationPolicy
  ) {}

  async geocode(query: string): Promise<GeocodedLocation> {
    if (this.apiKey.length === 0) {
      throw new GeocodingError('geocoding_unavailable', 'Geoapify geocoding is not configured (MCP_GEOAPIFY_API_KEY)');
    }

    const url = new URL(GEOCODE_ENDPOINT);
    url.searchParams.set('text', query);
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', '1');
    url.searchParams.set('apiKey', this.apiKey);
    this.destination.assertUrl(url.toString());

    const addresses = await lookup(url.hostname, { all: true });
    if (addresses.some((entry) => isPrivateAddress(entry.address))) {
      throw new GeocodingError('private_network_blocked', 'Geocoding destination resolves to a private address');
    }

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS)
      });
    } catch {
      // Never include the URL: it contains the API key.
      throw new GeocodingError('geocoding_request_failed', 'Geocoding request failed');
    }

    if (!response.ok) {
      throw new GeocodingError('geocoding_http_error', `Geocoding request failed with HTTP ${response.status}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GeocodingError('geocoding_invalid_response', 'Geocoding response was not valid JSON');
    }

    if (!body || typeof body !== 'object') {
      throw new GeocodingError('geocoding_invalid_response', 'Geocoding response was malformed');
    }

    const results = (body as Record<string, unknown>).results;
    if (!Array.isArray(results) || results.length === 0) {
      throw new GeocodingError('geocoding_no_results', 'Geocoding returned no matching addresses');
    }

    const first = results[0];
    if (!first || typeof first !== 'object') {
      throw new GeocodingError('geocoding_invalid_response', 'Geocoding response contained an invalid result');
    }

    const result = first as Record<string, unknown>;
    const latitude = finiteNumber(result.lat);
    const longitude = finiteNumber(result.lon);
    if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      throw new GeocodingError('geocoding_invalid_response', 'Geocoding response contained invalid coordinates');
    }

    const resultType = boundedText(result.result_type, 64);
    return {
      formattedAddress: boundedText(result.formatted, 300) ?? query,
      latitude,
      longitude,
      placeId: boundedText(result.place_id, 120),
      types: resultType ? [resultType] : [],
      // Display link only: no provider key is needed to open coordinates on a map.
      mapUrl: `https://www.google.com/maps?q=${latitude},${longitude}`
    };
  }
}
