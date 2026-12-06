import {
  SeekerLinkError,
  type SeekerDeviceInfo,
  type SeekerLinkRecord,
  type SeekerLocation
} from '../core/seeker-links.js';
import { DEFAULT_SEEKER_SITE, type SeekerSiteConfig } from '../core/seeker-site.js';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Parses browser-submitted coordinates. Never trusts extra fields. */
export function parseLocationPayload(body: unknown): SeekerLocation {
  if (!body || typeof body !== 'object') {
    throw new SeekerLinkError('invalid_location', 'Location payload must be a JSON object');
  }

  const input = body as Record<string, unknown>;
  const latitude = finiteNumber(input.latitude);
  const longitude = finiteNumber(input.longitude);
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new SeekerLinkError('invalid_location', 'Latitude/longitude are missing or out of range');
  }

  const accuracy = input.accuracyMeters === null || input.accuracyMeters === undefined
    ? null
    : finiteNumber(input.accuracyMeters);
  if (accuracy !== null && (accuracy < 0 || accuracy > 100_000)) {
    throw new SeekerLinkError('invalid_location', 'Accuracy is out of range');
  }
  const altitude = input.altitudeMeters === null || input.altitudeMeters === undefined
    ? null
    : finiteNumber(input.altitudeMeters);
  const altitudeAccuracy = input.altitudeAccuracyMeters === null || input.altitudeAccuracyMeters === undefined
    ? null
    : finiteNumber(input.altitudeAccuracyMeters);
  if (altitudeAccuracy !== null && (altitudeAccuracy < 0 || altitudeAccuracy > 100_000)) {
    throw new SeekerLinkError('invalid_location', 'Altitude accuracy is out of range');
  }
  const heading = input.headingDegrees === null || input.headingDegrees === undefined
    ? null
    : finiteNumber(input.headingDegrees);
  if (heading !== null && (heading < 0 || heading >= 360)) {
    throw new SeekerLinkError('invalid_location', 'Heading is out of range');
  }
  const speed = input.speedMps === null || input.speedMps === undefined
    ? null
    : finiteNumber(input.speedMps);
  if (speed !== null && speed < 0) {
    throw new SeekerLinkError('invalid_location', 'Speed is out of range');
  }

  const rawTime = typeof input.capturedAt === 'string' && input.capturedAt.length <= 100
    ? input.capturedAt
    : '';
  const capturedAt = rawTime && Number.isFinite(Date.parse(rawTime))
    ? new Date(rawTime).toISOString()
    : new Date().toISOString();

  return {
    latitude,
    longitude,
    accuracyMeters: accuracy,
    altitudeMeters: altitude,
    altitudeAccuracyMeters: altitudeAccuracy,
    headingDegrees: heading,
    speedMps: speed,
    capturedAt,
    source: 'browser-geolocation'
  };
}

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned.slice(0, maxLength) : null;
}

function boundedNumber(value: unknown, min: number, max: number): number | null {
  const number = finiteNumber(value);
  if (number === null || number < min || number > max) return null;
  return number;
}

/** Parses the optional device summary. Unknown fields are ignored. */
export function parseDevicePayload(body: unknown): SeekerDeviceInfo {
  if (!body || typeof body !== 'object') {
    throw new SeekerLinkError('invalid_device', 'Device payload must be a JSON object');
  }

  const input = body as Record<string, unknown>;
  const languages = Array.isArray(input.languages)
    ? input.languages
        .map((value) => boundedText(value, 35))
        .filter((value): value is string => Boolean(value))
        .slice(0, 8)
    : [];

  const rawTime = typeof input.capturedAt === 'string' && input.capturedAt.length <= 100
    ? input.capturedAt
    : '';
  const capturedAt = rawTime && Number.isFinite(Date.parse(rawTime))
    ? new Date(rawTime).toISOString()
    : new Date().toISOString();

  const connDownlink = boundedNumber(input.connectionDownlink, 0, 10_000);
  const connRtt = boundedNumber(input.connectionRtt, 0, 10_000);

  return {
    userAgent: boundedText(input.userAgent, 512),
    platform: boundedText(input.platform, 120),
    vendor: boundedText(input.vendor, 120),
    language: boundedText(input.language, 35),
    languages,
    timezone: boundedText(input.timezone, 80),
    screenWidth: boundedNumber(input.screenWidth, 0, 20_000),
    screenHeight: boundedNumber(input.screenHeight, 0, 20_000),
    screenAvailWidth: boundedNumber(input.screenAvailWidth, 0, 20_000),
    screenAvailHeight: boundedNumber(input.screenAvailHeight, 0, 20_000),
    innerWidth: boundedNumber(input.innerWidth, 0, 20_000),
    innerHeight: boundedNumber(input.innerHeight, 0, 20_000),
    pixelRatio: boundedNumber(input.pixelRatio, 0, 100),
    screenOrientation: boundedText(input.screenOrientation, 60),
    colorDepth: boundedNumber(input.colorDepth, 0, 64),
    hardwareConcurrency: boundedNumber(input.hardwareConcurrency, 0, 1024),
    deviceMemoryGb: boundedNumber(input.deviceMemoryGb, 0, 1024),
    maxTouchPoints: boundedNumber(input.maxTouchPoints, 0, 100),
    connectionType: boundedText(input.connectionType, 20),
    connectionDownlink: connDownlink,
    connectionRtt: connRtt,
    saveData: typeof input.saveData === 'boolean' ? input.saveData : null,
    cookieEnabled: typeof input.cookieEnabled === 'boolean' ? input.cookieEnabled : null,
    online: typeof input.online === 'boolean' ? input.online : null,
    doNotTrack: boundedText(input.doNotTrack, 20),
    capturedAt
  };
}

interface PageOptions {
  readonly title: string;
  readonly body: string;
  readonly site: SeekerSiteConfig;
  readonly width?: number;
}

function page(options: PageOptions): string {
  const { title, body, site } = options;
  const width = options.width ?? 760;
  return `<!doctype html>
<html lang="id" data-theme="${site.theme}" style="--accent:${site.accentColor}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="${site.theme}">
<title>${escapeHtml(title)}</title>
<style>
:root{--bg:#0b1020;--card:#121a2f;--card2:#18233d;--text:#eef4ff;--muted:#9fb0c9;--border:rgba(255,255,255,.09);--accent:#6ee7ff;--danger:#ff8d8d;--ok:#7ee2a8}
:root[data-theme="light"]{--bg:#f3f6fb;--card:#ffffff;--card2:#eef3f9;--text:#0f172a;--muted:#5b6b82;--border:rgba(15,23,42,.12);--danger:#b42318;--ok:#067647}
*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;color:var(--text);background:radial-gradient(1100px 560px at 0% -10%,color-mix(in srgb,var(--accent) 22%,transparent),transparent),radial-gradient(900px 500px at 100% 0%,color-mix(in srgb,var(--accent) 12%,transparent),transparent),var(--bg);padding:20px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.topbar{width:min(${width}px,100%);margin:0 auto 16px;display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.brand{display:inline-flex;gap:10px;align-items:center;color:var(--text);font-weight:800;letter-spacing:-.01em}
.brand:hover{text-decoration:none}.logo{width:34px;height:34px;object-fit:contain;border-radius:9px;background:var(--card2)}
nav{display:flex;gap:12px;flex-wrap:wrap;font-size:.92rem;font-weight:600}nav a{color:var(--muted)}
.wrap{width:min(${width}px,100%);margin:0 auto}.card{background:linear-gradient(180deg,rgba(255,255,255,.04),transparent 30%),var(--card);border:1px solid var(--border);border-radius:24px;padding:28px;box-shadow:0 20px 60px rgba(0,0,0,.28)}
.badge{display:inline-flex;gap:8px;align-items:center;padding:6px 12px;border-radius:999px;background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--accent);font-size:.82rem;font-weight:700}
.badge.ok{background:color-mix(in srgb,var(--ok) 16%,transparent);color:var(--ok)}
h1{margin:14px 0 10px;font-size:clamp(1.8rem,4vw,2.7rem);line-height:1.1;letter-spacing:-.025em}
h2{margin:22px 0 8px;font-size:1.05rem}p{line-height:1.7;color:var(--text)}.muted,.sub{color:var(--muted)}
.sub{font-size:1.05rem;margin-top:0}
.notice{margin:18px 0;padding:14px 16px;border-radius:16px;background:var(--card2);border:1px solid var(--border);color:var(--text)}
button{appearance:none;border:0;border-radius:16px;padding:16px 22px;font:inherit;font-weight:800;font-size:1rem;color:#08111f;background:linear-gradient(135deg,var(--accent),color-mix(in srgb,var(--accent) 55%,#ffffff));cursor:pointer;width:100%;box-shadow:0 10px 30px color-mix(in srgb,var(--accent) 25%,transparent);transition:transform .12s ease,filter .12s ease}
button:hover{transform:translateY(-1px);filter:brightness(1.03)}button:active{transform:translateY(0)}button[disabled]{opacity:.65;cursor:wait}
.status{margin-top:14px;padding:12px 14px;border-radius:14px;background:var(--card2);color:var(--muted);white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,monospace;font-size:.9rem}
.status.ok{color:var(--ok)}.status.err{color:var(--danger)}
.check{display:flex;gap:10px;align-items:flex-start;margin:14px 0;color:var(--muted);font-size:.94rem;line-height:1.5}
.check input{margin-top:3px;width:18px;height:18px;accent-color:var(--accent)}
.meta{margin-top:16px;font-size:.82rem;color:var(--muted)}code{background:var(--card2);padding:.12rem .35rem;border-radius:.35rem;color:var(--text);word-break:break-all}
ul{padding-left:20px}li{margin:8px 0;color:var(--text)}
.footer{width:min(${width}px,100%);margin:16px auto 0;text-align:center;color:var(--muted);font-size:.78rem}
</style>
</head>
<body>
${site.nav.length > 0 || site.logoUrl
    ? `<header class="topbar"><a class="brand" href="#"><span>${site.logoUrl ? `<img class="logo" src="${escapeHtml(site.logoUrl)}" alt="">` : ''}</span><span>${escapeHtml(site.pageTitle)}</span></a><nav>${site.nav.map((item) => `<a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a>`).join('')}</nav></header>`
    : ''}
<div class="wrap"><div class="card">${body}</div><div class="footer">${escapeHtml(site.footer)}</div></div>
</body>
</html>`;
}

/** Renders a standalone error page for invalid/expired links. */
export function renderSeekerErrorPage(title: string, message: string): string {
  return page({
    title,
    site: DEFAULT_SEEKER_SITE,
    body: `<span class="badge">Seeker</span><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p>`
  });
}

function legacySite(record: SeekerLinkRecord): SeekerSiteConfig {
  return {
    ...DEFAULT_SEEKER_SITE,
    pageTitle: record.pageTitle ?? DEFAULT_SEEKER_SITE.pageTitle,
    headline: record.pageTitle ?? DEFAULT_SEEKER_SITE.headline,
    subheadline: record.message ?? DEFAULT_SEEKER_SITE.subheadline,
    buttonLabel: record.buttonLabel ?? 'Klik di sini',
    badge: 'Lokasi aman · butuh izin',
    collectDeviceInfo: false
  };
}

function siteOf(record: SeekerLinkRecord): SeekerSiteConfig {
  return record.site ?? legacySite(record);
}

function deviceRows(device: SeekerDeviceInfo): string {
  const rows: string[] = [];
  if (device.platform) rows.push(`<li>Platform: <code>${escapeHtml(device.platform)}</code></li>`);
  if (device.vendor) rows.push(`<li>Vendor: <code>${escapeHtml(device.vendor)}</code></li>`);
  if (device.language) rows.push(`<li>Bahasa: <code>${escapeHtml(device.language)}</code></li>`);
  if (device.timezone) rows.push(`<li>Zona waktu: <code>${escapeHtml(device.timezone)}</code></li>`);
  if (device.screenWidth !== null && device.screenHeight !== null) {
    const avail = device.screenAvailWidth !== null && device.screenAvailHeight !== null ? ` (avail ${device.screenAvailWidth}x${device.screenAvailHeight})` : '';
    rows.push(`<li>Layar: <code>${device.screenWidth}x${device.screenHeight}${avail} @${device.pixelRatio ?? '?'}x</code></li>`);
  }
  if (device.innerWidth !== null && device.innerHeight !== null) {
    rows.push(`<li>Viewport: <code>${device.innerWidth}x${device.innerHeight}</code></li>`);
  }
  if (device.screenOrientation) rows.push(`<li>Orientasi: <code>${escapeHtml(device.screenOrientation)}</code></li>`);
  if (device.colorDepth !== null) rows.push(`<li>Color depth: <code>${device.colorDepth}-bit</code></li>`);
  if (device.hardwareConcurrency !== null) {
    rows.push(`<li>CPU: <code>${device.hardwareConcurrency} core</code></li>`);
  }
  if (device.deviceMemoryGb !== null) {
    rows.push(`<li>RAM: <code>${device.deviceMemoryGb} GB</code></li>`);
  }
  if (device.maxTouchPoints !== null) {
    rows.push(`<li>Touch: <code>${device.maxTouchPoints} titik</code></li>`);
  }
  if (device.connectionType) {
    const parts = [escapeHtml(device.connectionType)];
    if (device.connectionDownlink !== null) parts.push(`${device.connectionDownlink} Mbps`);
    if (device.connectionRtt !== null) parts.push(`${device.connectionRtt} ms RTT`);
    if (device.saveData === true) parts.push('save-data');
    rows.push(`<li>Koneksi: <code>${parts.join(' · ')}</code></li>`);
  }
  if (device.cookieEnabled !== null) rows.push(`<li>Cookies: <code>${device.cookieEnabled ? 'enabled' : 'disabled'}</code></li>`);
  if (device.online !== null) rows.push(`<li>Online: <code>${device.online ? 'yes' : 'no'}</code></li>`);
  if (device.doNotTrack) rows.push(`<li>DoNotTrack: <code>${escapeHtml(device.doNotTrack)}</code></li>`);
  if (device.userAgent) rows.push(`<li>UA: <code>${escapeHtml(device.userAgent)}</code></li>`);
  return rows.join('');
}

function pendingPage(record: SeekerLinkRecord, token: string): string {
  const site = siteOf(record);
  const label = escapeHtml(record.label ?? 'Tautan lokasi');
  const expires = escapeHtml(new Date(record.expiresAt).toLocaleString('id-ID'));
  const endpoint = `/seeker/${encodeURIComponent(token)}`;
  const deviceToggle = site.collectDeviceInfo
    ? '<label class="check"><input id="wantDevice" type="checkbox" checked> Sertakan info perangkat (platform, layar, bahasa, zona waktu, koneksi).</label>'
    : '';

  return page({
    title: site.pageTitle,
    site,
    body: `<span class="badge">${escapeHtml(site.badge)}</span>
<h1>${escapeHtml(site.headline)}</h1>
<p class="sub">${escapeHtml(site.subheadline)}</p>
${site.body ? `<p>${escapeHtml(site.body)}</p>` : ''}
<div class="notice"><strong>Penting:</strong> halaman ini <strong>tidak mengirim apa pun otomatis</strong>. Lokasi hanya dikirim setelah kamu menekan tombol dan menyetujui izin dari browser.${site.collectDeviceInfo ? ' Info perangkat hanya ikut terkirim jika centangnya aktif.' : ''}</div>
${deviceToggle}
<button id="share" type="button">${escapeHtml(site.buttonLabel)}</button>
<div id="status" class="status">Siap. Menunggu kamu klik tombol.</div>
<p class="meta"><strong>${label}</strong> · Kedaluwarsa: ${expires}</p>
<script>
const endpoint = ${JSON.stringify(endpoint)};
const status = document.getElementById('status');
const button = document.getElementById('share');
function setStatus(text, kind) {
  status.textContent = text;
  status.className = 'status' + (kind ? ' ' + kind : '');
}
function devicePayload() {
  const nav = navigator;
  const conn = nav.connection || nav.mozConnection || nav.webkitConnection;
  const screen = window.screen || {};
  let timezone = null;
  let screenOrientation = null;
  try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (error) {}
  try { screenOrientation = screen.orientation && screen.orientation.type ? screen.orientation.type : null; } catch (error) {}
  return {
    userAgent: typeof nav.userAgent === 'string' ? nav.userAgent : null,
    platform: typeof nav.platform === 'string' ? nav.platform : null,
    vendor: typeof nav.vendor === 'string' ? nav.vendor : null,
    language: typeof nav.language === 'string' ? nav.language : null,
    languages: Array.isArray(nav.languages) ? nav.languages.slice(0, 8) : [],
    timezone,
    screenWidth: Number.isFinite(screen.width) ? screen.width : null,
    screenHeight: Number.isFinite(screen.height) ? screen.height : null,
    screenAvailWidth: Number.isFinite(screen.availWidth) ? screen.availWidth : null,
    screenAvailHeight: Number.isFinite(screen.availHeight) ? screen.availHeight : null,
    innerWidth: Number.isFinite(window.innerWidth) ? window.innerWidth : null,
    innerHeight: Number.isFinite(window.innerHeight) ? window.innerHeight : null,
    pixelRatio: Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : null,
    screenOrientation,
    colorDepth: Number.isFinite(screen.colorDepth) ? screen.colorDepth : null,
    hardwareConcurrency: Number.isFinite(nav.hardwareConcurrency) ? nav.hardwareConcurrency : null,
    deviceMemoryGb: Number.isFinite(nav.deviceMemory) ? nav.deviceMemory : null,
    maxTouchPoints: Number.isFinite(nav.maxTouchPoints) ? nav.maxTouchPoints : null,
    connectionType: conn && typeof conn.effectiveType === 'string' ? conn.effectiveType : null,
    connectionDownlink: conn && Number.isFinite(conn.downlink) ? conn.downlink : null,
    connectionRtt: conn && Number.isFinite(conn.rtt) ? conn.rtt : null,
    saveData: conn && typeof conn.saveData === 'boolean' ? conn.saveData : null,
    cookieEnabled: typeof nav.cookieEnabled === 'boolean' ? nav.cookieEnabled : null,
    online: typeof nav.onLine === 'boolean' ? nav.onLine : null,
    doNotTrack: typeof nav.doNotTrack === 'string' ? nav.doNotTrack : (typeof window.doNotTrack === 'string' ? window.doNotTrack : null),
    capturedAt: new Date().toISOString()
  };
}
async function send(path, payload) {
  const response = await fetch(endpoint + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || ('HTTP ' + response.status));
  return data;
}
function getPosition(options) {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}
function locationErrorText(error) {
  if (!error) return 'lokasi tidak tersedia.';
  if (error.code === 1) return 'izin lokasi ditolak. Buka pengaturan browser/Acode dan izinkan lokasi untuk halaman ini.';
  if (error.code === 2) return 'lokasi tidak tersedia. Pastikan GPS/location service perangkat aktif.';
  if (error.code === 3) return 'waktu habis menunggu lokasi. Coba lagi, atau pindah ke area dengan sinyal lebih baik.';
  return error.message || ('kode ' + error.code);
}
async function requestLocation() {
  const attempts = [
    { label: 'presisi', options: { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 } },
    { label: 'jaringan', options: { enableHighAccuracy: false, timeout: 30000, maximumAge: 300000 } }
  ];
  let lastError = null;
  for (const attempt of attempts) {
    setStatus('Menunggu izin/lokasi ' + attempt.label + ' dari browser…');
    try {
      return await getPosition(attempt.options);
    } catch (error) {
      lastError = error;
      if (error && error.code === 1) break;
    }
  }
  throw lastError || new Error('Location unavailable');
}
button.addEventListener('click', async () => {
  button.disabled = true;
  const toggle = document.getElementById('wantDevice');
  let deviceSent = false;
  if (toggle && toggle.checked) {
    setStatus('Mengirim info perangkat…');
    try { await send('/device', devicePayload()); deviceSent = true; }
    catch (error) { /* location can still be sent; the failure is reported below */ }
  }
  if (!navigator.geolocation) {
    setStatus('Browser tidak mendukung geolocation.' + (deviceSent ? ' Info perangkat sudah terkirim.' : ''), 'err');
    button.disabled = false;
    return;
  }
  try {
    const position = await requestLocation();
    setStatus('Mengirim koordinat…');
    await send('/location', {
      latitude: position.coords.latitude,
      longitude: position.coords.longitude,
      accuracyMeters: Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : null,
      altitudeMeters: Number.isFinite(position.coords.altitude) ? position.coords.altitude : null,
      altitudeAccuracyMeters: Number.isFinite(position.coords.altitudeAccuracy) ? position.coords.altitudeAccuracy : null,
      headingDegrees: Number.isFinite(position.coords.heading) ? position.coords.heading : null,
      speedMps: Number.isFinite(position.coords.speed) ? position.coords.speed : null,
      capturedAt: new Date(position.timestamp).toISOString()
    });
    setStatus('Berhasil dikirim. Memuat hasil…', 'ok');
    window.location.reload();
  } catch (error) {
    const prefix = deviceSent ? 'Info perangkat sudah terkirim, tetapi ' : '';
    setStatus(prefix + 'lokasi gagal: ' + locationErrorText(error) + ' Klik tombol lagi untuk coba ulang.', 'err');
    button.disabled = false;
  }
});
</script>`
  });
}

function completedPage(record: SeekerLinkRecord, token: string): string {
  const site = siteOf(record);
  const location = record.location;
  if (!location) return pendingPage(record, token);
  const label = escapeHtml(record.label ?? 'Tautan lokasi');
  const mapUrl = `https://www.google.com/maps?q=${location.latitude},${location.longitude}`;
  const device = record.device
    ? `<h2>Info perangkat</h2><ul>${deviceRows(record.device)}</ul>`
    : '';
  const extraLoc: string[] = [];
  if (location.altitudeMeters !== null) {
    const altAcc = location.altitudeAccuracyMeters !== null ? ` (±${location.altitudeAccuracyMeters} m)` : '';
    extraLoc.push(`<li>Ketinggian: <code>${location.altitudeMeters} m${altAcc}</code></li>`);
  }
  if (location.headingDegrees !== null) extraLoc.push(`<li>Arah (heading): <code>${location.headingDegrees}°</code></li>`);
  if (location.speedMps !== null) extraLoc.push(`<li>Kecepatan: <code>${location.speedMps} m/s</code></li>`);
  return page({
    title: 'Lokasi diterima',
    site,
    body: `<span class="badge ok">Berhasil</span>
<h1>Lokasi diterima</h1>
<p><strong>${label}</strong> sudah selesai. Koordinat dikirim balik ke server MCP setelah kamu menyetujui izin browser.</p>
<ul>
<li>Latitude: <code>${location.latitude}</code></li>
<li>Longitude: <code>${location.longitude}</code></li>
<li>Akurasi: <code>${location.accuracyMeters === null ? 'tidak dilaporkan' : `±${location.accuracyMeters} m`}</code></li>
${extraLoc.join('\n')}
<li>Waktu: <code>${escapeHtml(location.capturedAt)}</code></li>
</ul>
${site.showMap ? `<p><a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer">Buka di Google Maps</a></p>` : ''}
${device}
<p class="meta">Token: <code>${escapeHtml(token)}</code></p>`
  });
}

/** Renders the consent page or the completed result page for a seeker link. */
export function renderSeekerLinkPage(record: SeekerLinkRecord | null, token: string): string {
  if (!record) {
    return renderSeekerErrorPage(
      'Link tidak valid',
      'Link tidak ditemukan atau sudah kedaluwarsa. Minta link baru dari pembuatnya.'
    );
  }
  if (record.status === 'completed' && record.location) {
    return completedPage(record, token);
  }
  return pendingPage(record, token);
}

function checked(value: boolean): string {
  return value ? ' checked' : '';
}

function editorDataSection(record: SeekerLinkRecord): string {
  const items: string[] = [];
  if (record.location) {
    const mapUrl = `https://www.google.com/maps?q=${record.location.latitude},${record.location.longitude}`;
    const extra: string[] = [];
    if (record.location.altitudeMeters !== null) extra.push(`alt ${record.location.altitudeMeters}m`);
    if (record.location.headingDegrees !== null) extra.push(`hdg ${record.location.headingDegrees}°`);
    if (record.location.speedMps !== null) extra.push(`${record.location.speedMps} m/s`);
    const extraText = extra.length > 0 ? ` · ${extra.join(' · ')}` : '';
    items.push(`<li>Lokasi: <code>${record.location.latitude}, ${record.location.longitude}</code> · akurasi <code>±${record.location.accuracyMeters ?? '?'} m</code>${extraText} · <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer">Maps</a></li>`);
  }
  if (record.device) {
    const devParts = [
      record.device.platform ?? 'tidak diketahui',
      record.device.language ?? '-',
      record.device.screenWidth && record.device.screenHeight ? `${record.device.screenWidth}x${record.device.screenHeight}` : null,
      record.device.connectionType ?? null
    ].filter(Boolean).join(' · ');
    items.push(`<li>Perangkat: <code>${escapeHtml(devParts)}</code></li>`);
    if (record.device.userAgent) {
      items.push(`<li>UA: <code>${escapeHtml(record.device.userAgent)}</code></li>`);
    }
  }
  return items.length > 0
    ? `<ul>${items.join('')}</ul>`
    : '<p class="muted">Belum ada data. Bagikan link ke perangkat target, lalu minta pemiliknya menekan tombol.</p>';
}

/**
 * Web editor for a published seeker page. It is only rendered after the edit
 * key matches, so the public share link cannot be used to change the page.
 */
export function renderSeekerEditorPage(
  record: SeekerLinkRecord,
  token: string,
  editKey: string,
  shareUrl: string
): string {
  const site = record.site ?? DEFAULT_SEEKER_SITE;
  const navText = site.nav.map((item) => `${item.label} | ${item.href}`).join('\n');
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Seeker Studio · ${escapeHtml(site.pageTitle)}</title>
<style>
:root{--bg:#0b1020;--card:#121a2f;--card2:#18233d;--text:#eef4ff;--muted:#9fb0c9;--border:rgba(255,255,255,.09);--accent:#6ee7ff;--danger:#ff8d8d;--ok:#7ee2a8}
*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;color:var(--text);background:radial-gradient(1100px 560px at 0% -10%,rgba(110,231,255,.18),transparent),var(--bg);padding:20px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.topbar{width:min(1100px,100%);margin:0 auto 16px;display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.brand{font-weight:800;color:var(--text);letter-spacing:-.01em}nav{display:flex;gap:12px;font-size:.92rem;font-weight:600}
.editor{width:min(1100px,100%);margin:0 auto;display:grid;grid-template-columns:minmax(0,1.25fr) minmax(300px,.75fr);gap:16px;align-items:start}
@media (max-width:820px){.editor{grid-template-columns:1fr}}
.card{background:linear-gradient(180deg,rgba(255,255,255,.04),transparent 30%),var(--card);border:1px solid var(--border);border-radius:22px;padding:22px;box-shadow:0 20px 60px rgba(0,0,0,.28)}
h1{margin:0 0 6px;font-size:1.45rem;letter-spacing:-.02em}h2{margin:18px 0 10px;font-size:1rem}
p{line-height:1.6}.muted{color:var(--muted);font-size:.92rem}
label{display:block;margin-top:12px;font-size:.86rem;font-weight:700;color:var(--muted)}
input,textarea,select{width:100%;margin-top:6px;padding:11px 12px;border-radius:12px;border:1px solid var(--border);background:var(--card2);color:var(--text);font:inherit;font-size:.94rem}
textarea{resize:vertical;min-height:74px}input[type="checkbox"]{width:auto;margin:0;accent-color:var(--accent)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}@media (max-width:620px){.grid{grid-template-columns:1fr}}
.check{display:flex;gap:10px;align-items:center;margin-top:14px;color:var(--muted);font-size:.9rem;font-weight:600}
button{appearance:none;border:0;border-radius:14px;padding:14px 18px;font:inherit;font-weight:800;font-size:1rem;color:#08111f;background:linear-gradient(135deg,var(--accent),#98f5d2);cursor:pointer;width:100%;margin-top:18px}
button[disabled]{opacity:.65;cursor:wait}
.status{margin-top:12px;padding:11px 13px;border-radius:12px;background:var(--card2);color:var(--muted);white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,monospace;font-size:.86rem}
.status.ok{color:var(--ok)}.status.err{color:var(--danger)}
#links{margin-top:10px;font-size:.9rem;line-height:1.8;word-break:break-all}
.preview{border-radius:18px;padding:18px;background:var(--card2);border:1px solid var(--border);color:var(--text)}
.preview[data-theme="light"]{background:#fff;color:#0f172a}
.preview .badge{display:inline-block;padding:4px 10px;border-radius:999px;background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--accent);font-size:.74rem;font-weight:800}
.preview h1{font-size:1.5rem;margin:12px 0 6px}.preview p{font-size:.9rem;margin:6px 0;color:inherit;opacity:.82}
.preview button{width:100%;margin-top:12px;padding:11px;font-size:.9rem;border-radius:12px;background:linear-gradient(135deg,var(--accent),#98f5d2);color:#08111f}
.preview nav{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px;font-size:.8rem}
.preview nav a{color:var(--accent)}.preview .footer{font-size:.72rem;opacity:.6;margin-top:10px}
ul{padding-left:18px}li{margin:7px 0;font-size:.88rem;line-height:1.5}code{background:var(--card2);padding:.1rem .3rem;border-radius:.3rem;word-break:break-all}
</style>
</head>
<body>
<header class="topbar"><span class="brand">Seeker Studio</span><nav><a href="${escapeHtml(shareUrl)}" target="_blank" rel="noopener noreferrer">Lihat halaman share</a></nav></header>
<main class="editor">
<section class="card">
<h1>Edit halaman seeker</h1>
<p class="muted">Ubah header, nav, teks, dan warna. Fungsi lokasi + info perangkat tetap berjalan. Perubahan langsung dipakai oleh link share.</p>
<p class="muted">Share: <a href="${escapeHtml(shareUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(shareUrl)}</a></p>
<div class="grid">
<label>Judul halaman<input id="pageTitle" maxlength="80" value="${escapeHtml(site.pageTitle)}"></label>
<label>Badge<input id="badge" maxlength="40" value="${escapeHtml(site.badge)}"></label>
</div>
<label>Headline<input id="headline" maxlength="120" value="${escapeHtml(site.headline)}"></label>
<label>Subheadline<input id="subheadline" maxlength="280" value="${escapeHtml(site.subheadline)}"></label>
<label>Body<textarea id="body" maxlength="600" rows="3">${escapeHtml(site.body)}</textarea></label>
<div class="grid">
<label>Label tombol<input id="buttonLabel" maxlength="60" value="${escapeHtml(site.buttonLabel)}"></label>
<label>Footer<input id="footer" maxlength="160" value="${escapeHtml(site.footer)}"></label>
</div>
<div class="grid">
<label>Warna aksen<input id="accentColor" type="color" value="${escapeHtml(site.accentColor)}"></label>
<label>Tema<select id="theme"><option value="dark"${site.theme === 'dark' ? ' selected' : ''}>Dark</option><option value="light"${site.theme === 'light' ? ' selected' : ''}>Light</option></select></label>
</div>
<label>Logo URL (opsional)<input id="logoUrl" maxlength="500" placeholder="https://..." value="${escapeHtml(site.logoUrl ?? '')}"></label>
<label>Nav (satu per baris: Label | URL)<textarea id="nav" rows="4" placeholder="Home | /&#10;Docs | https://example.com">${escapeHtml(navText)}</textarea></label>
<label class="check"><input id="showMap" type="checkbox"${checked(site.showMap)}> Tampilkan link Google Maps di halaman hasil</label>
<label class="check"><input id="collectDeviceInfo" type="checkbox"${checked(site.collectDeviceInfo)}> Izinkan pengunjung mengirim info perangkat</label>
<button id="save" type="button">Simpan perubahan</button>
<div id="saveStatus" class="status">Belum ada perubahan.</div>
<div id="links"></div>
<h2>Data terkumpul</h2>
${editorDataSection(record)}
</section>
<aside class="card">
<h2 style="margin-top:0">Preview</h2>
<div id="preview" class="preview" data-theme="${site.theme}" style="--accent:${site.accentColor}">
<nav id="pvNav"></nav>
<span class="badge" id="pvBadge">${escapeHtml(site.badge)}</span>
<h1 id="pvHeadline">${escapeHtml(site.headline)}</h1>
<p id="pvSub">${escapeHtml(site.subheadline)}</p>
<p id="pvBody">${escapeHtml(site.body)}</p>
<button id="pvButton" type="button">${escapeHtml(site.buttonLabel)}</button>
<div class="footer" id="pvFooter">${escapeHtml(site.footer)}</div>
</div>
<p class="muted" style="margin-top:14px">Halaman ini hanya bisa dibuka dengan key edit. Jangan bagikan URL edit ke orang lain.</p>
</aside>
</main>
<script>
const EDIT_KEY = ${JSON.stringify(editKey)};
const $ = (id) => document.getElementById(id);
function safeHref(value) {
  return /^(https?:\\/\\/|\\/(?!\\/)|#)/i.test(value);
}
function parseNav(raw) {
  return raw.split('\\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const index = line.indexOf('|');
    if (index < 0) return { label: line, href: '#' };
    return { label: line.slice(0, index).trim(), href: line.slice(index + 1).trim() };
  });
}
function updatePreview() {
  $('pvBadge').textContent = $('badge').value;
  $('pvHeadline').textContent = $('headline').value;
  $('pvSub').textContent = $('subheadline').value;
  $('pvBody').textContent = $('body').value;
  $('pvButton').textContent = $('buttonLabel').value;
  $('pvFooter').textContent = $('footer').value;
  $('preview').setAttribute('data-theme', $('theme').value);
  $('preview').style.setProperty('--accent', $('accentColor').value);
  const nav = $('pvNav');
  nav.textContent = '';
  for (const item of parseNav($('nav').value)) {
    const link = document.createElement('a');
    link.textContent = item.label;
    if (safeHref(item.href)) link.href = item.href;
    nav.appendChild(link);
  }
}
document.querySelectorAll('input,textarea,select').forEach((element) => {
  element.addEventListener('input', updatePreview);
  element.addEventListener('change', updatePreview);
});
function setStatus(text, kind) {
  const element = $('saveStatus');
  element.textContent = text;
  element.className = 'status' + (kind ? ' ' + kind : '');
}
$('save').addEventListener('click', async () => {
  const button = $('save');
  button.disabled = true;
  setStatus('Menyimpan…');
  const payload = {
    pageTitle: $('pageTitle').value.trim(),
    badge: $('badge').value.trim(),
    headline: $('headline').value.trim(),
    subheadline: $('subheadline').value.trim(),
    body: $('body').value.trim(),
    buttonLabel: $('buttonLabel').value.trim(),
    footer: $('footer').value.trim(),
    accentColor: $('accentColor').value,
    theme: $('theme').value,
    logoUrl: $('logoUrl').value.trim() || null,
    nav: parseNav($('nav').value),
    showMap: $('showMap').checked,
    collectDeviceInfo: $('collectDeviceInfo').checked
  };
  try {
    const response = await fetch(location.pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: EDIT_KEY, site: payload })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const issues = Array.isArray(data.issues) ? data.issues.join('; ') : '';
      throw new Error(issues || data.message || data.error || ('HTTP ' + response.status));
    }
    setStatus('Tersimpan. Halaman share sudah diperbarui.', 'ok');
    const links = $('links');
    links.textContent = '';
    const share = document.createElement('a');
    share.href = data.shareUrl;
    share.textContent = 'Buka halaman share';
    share.target = '_blank';
    share.rel = 'noopener noreferrer';
    links.appendChild(share);
    if (data.mapsUrl) {
      links.appendChild(document.createTextNode(' · '));
      const maps = document.createElement('a');
      maps.href = data.mapsUrl;
      maps.textContent = 'Google Maps';
      maps.target = '_blank';
      maps.rel = 'noopener noreferrer';
      links.appendChild(maps);
    }
  } catch (error) {
    setStatus('Gagal menyimpan: ' + (error && error.message ? error.message : 'network error'), 'err');
  } finally {
    button.disabled = false;
  }
});
updatePreview();
</script>
</body>
</html>`;
}
