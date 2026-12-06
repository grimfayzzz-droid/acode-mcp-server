import type { Logger } from 'pino';
import type { SeekerDeviceInfo, SeekerLinkRecord, SeekerLocation } from '../core/seeker-links.js';
import type { AppConfig } from '../types/index.js';
import { seekerMapsUrl, seekerShareUrl } from './seeker-urls.js';

export function formatLocationSummary(location: SeekerLocation): string {
  const accuracy = location.accuracyMeters === null ? '' : ` (±${location.accuracyMeters} m)`;
  const alt = location.altitudeMeters === null ? '' : ` alt ${location.altitudeMeters}m`;
  return `${location.latitude}, ${location.longitude}${accuracy}${alt}`;
}

export function formatDeviceSummary(device: SeekerDeviceInfo): string {
  const parts = [
    device.platform,
    device.language,
    device.screenWidth !== null && device.screenHeight !== null
      ? `${device.screenWidth}x${device.screenHeight}`
      : null,
    device.timezone,
    device.connectionType
  ];
  return parts.filter((part): part is string => Boolean(part)).join(' · ');
}

function dataSummary(record: SeekerLinkRecord): string {
  const parts = [
    record.location ? `lokasi ${formatLocationSummary(record.location)}` : null,
    record.device ? `perangkat ${formatDeviceSummary(record.device)}` : null
  ].filter((part): part is string => Boolean(part));
  return parts.join(' · ');
}

/**
 * Terminal-facing summary after a site is published or edited. The edit key is
 * deliberately omitted: it is returned once in the MCP tool response and must
 * not be persisted to the NDJSON log files.
 */
export function logSeekerSiteReady(logger: Logger, config: AppConfig, record: SeekerLinkRecord): void {
  logger.info(
    {
      shareUrl: seekerShareUrl(config, record.token),
      mapsUrl: record.location ? seekerMapsUrl(record.location.latitude, record.location.longitude) : null,
      summary: dataSummary(record) || 'menunggu data dari target',
      status: record.status
    },
    'Seeker site ready'
  );
}

export function logSeekerData(logger: Logger, config: AppConfig, record: SeekerLinkRecord): void {
  logger.info(
    {
      shareUrl: seekerShareUrl(config, record.token),
      mapsUrl: record.location ? seekerMapsUrl(record.location.latitude, record.location.longitude) : null,
      summary: dataSummary(record) || 'data diterima',
      status: record.status
    },
    'Seeker data received'
  );
}
