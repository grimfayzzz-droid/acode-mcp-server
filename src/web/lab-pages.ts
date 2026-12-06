import type { Request } from 'express';
import {
  LabError,
  type LabFingerprintRecord,
  type LabJson,
  type LabPhishEvent,
  type LabPhishEventType,
  type LabPhishInputSummary,
  type LabPhishPageConfig,
  type LabPhishRecord,
  type LabServerMeta,
  type LabTier
} from '../core/lab-store.js';
import { escapeHtml } from './seeker-link-page.js';

const MAX_TEXT_LENGTH = 512;
const MAX_ARRAY_LENGTH = 80;
const MAX_OBJECT_KEYS = 80;
const COMPONENT_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function cleanText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LENGTH);
}

/** Bounds arbitrary browser JSON so a lab page cannot flood memory or tools. */
export function sanitizeLabValue(value: unknown, depth = 0): LabJson {
  if (depth > 6) return null;
  if (value === null) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_LENGTH).map((item) => sanitizeLabValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, LabJson> = Object.create(null) as Record<string, LabJson>;
    let count = 0;
    for (const [key, item] of Object.entries(source)) {
      if (count >= MAX_OBJECT_KEYS) break;
      if (item === undefined) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!COMPONENT_KEY_PATTERN.test(key)) continue;
      result[key] = sanitizeLabValue(item, depth + 1);
      count += 1;
    }
    return result;
  }
  return null;
}

function boundedInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.trunc(value);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

export function parseFingerprintPayload(body: unknown): { tier: LabTier; data: LabJson } {
  if (!body || typeof body !== 'object') {
    throw new LabError('invalid_payload', 'Fingerprint payload must be a JSON object');
  }
  const input = body as Record<string, unknown>;
  const tier = input.tier;
  if (tier !== 'tier1' && tier !== 'tier2' && tier !== 'tier3') {
    throw new LabError('invalid_tier', 'tier must be one of tier1, tier2, tier3');
  }
  return { tier, data: sanitizeLabValue(input.data ?? {}) };
}

export interface ParsedPhishEvent {
  readonly type: LabPhishEventType;
  readonly device: LabJson | null;
  readonly input: LabPhishInputSummary | null;
}

/**
 * Accepts only an event type, bounded device JSON, and numeric input lengths.
 * Raw `username` / `password` fields are deliberately ignored and never stored.
 */
export function parsePhishEventPayload(body: unknown): ParsedPhishEvent {
  if (!body || typeof body !== 'object') {
    throw new LabError('invalid_payload', 'Event payload must be a JSON object');
  }
  const input = body as Record<string, unknown>;
  const type = input.type;
  if (type !== 'opened' && type !== 'clicked' && type !== 'submitted') {
    throw new LabError('invalid_event', 'type must be opened, clicked, or submitted');
  }

  const device = input.device === undefined || input.device === null
    ? null
    : sanitizeLabValue(input.device);

  let summary: LabPhishInputSummary | null = null;
  if (input.input && typeof input.input === 'object') {
    const raw = input.input as Record<string, unknown>;
    const filledFields = Array.isArray(raw.filledFields)
      ? raw.filledFields
          .filter((value): value is string => typeof value === 'string')
          .map((value) => cleanText(value))
          .filter((value) => value.length > 0)
          .slice(0, 10)
      : [];
    summary = {
      usernameLength: boundedInt(raw.usernameLength, 0, 4096),
      passwordLength: boundedInt(raw.passwordLength, 0, 4096),
      filledFields
    };
  }

  return { type, device, input: type === 'submitted' ? summary : null };
}

function headerText(req: Request, name: string): string | null {
  const value = req.headers[name];
  return typeof value === 'string' ? cleanText(value) : null;
}

/** Server-side request metadata collected alongside the browser payload. */
export function labServerMeta(req: Request): LabServerMeta {
  return {
    ip: typeof req.ip === 'string' ? cleanText(req.ip) : null,
    userAgent: headerText(req, 'user-agent'),
    acceptLanguage: headerText(req, 'accept-language'),
    secChUa: headerText(req, 'sec-ch-ua'),
    secChUaMobile: headerText(req, 'sec-ch-ua-mobile'),
    secChUaPlatform: headerText(req, 'sec-ch-ua-platform'),
    referer: headerText(req, 'referer'),
    capturedAt: new Date().toISOString()
  };
}

interface ShellOptions {
  readonly title: string;
  readonly body: string;
  readonly accent: string;
  readonly theme: 'dark' | 'light';
  readonly footer: string;
  readonly width?: number;
}

function shell(options: ShellOptions): string {
  const width = options.width ?? 860;
  return `<!doctype html>
<html lang="id" data-theme="${options.theme}" style="--accent:${escapeHtml(options.accent)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="${options.theme}">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(options.title)}</title>
<style>
:root{--bg:#070b16;--card:#0e1526;--card2:#141d33;--text:#eef4ff;--muted:#93a4bf;--border:rgba(255,255,255,.09);--accent:#22d3ee;--ok:#4ade80;--warn:#fbbf24}
:root[data-theme="light"]{--bg:#eef3fb;--card:#ffffff;--card2:#f1f5fb;--text:#0f172a;--muted:#5b6b82;--border:rgba(15,23,42,.12);--ok:#15803d;--warn:#b45309}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text);background:
radial-gradient(900px 480px at 0% -10%,color-mix(in srgb,var(--accent) 18%,transparent),transparent),
radial-gradient(800px 460px at 100% 0%,color-mix(in srgb,var(--accent) 10%,transparent),transparent),
var(--bg);padding:22px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.shell{width:min(${width}px,100%);margin:0 auto}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px}
.brand{display:inline-flex;align-items:center;gap:10px;font-weight:800;letter-spacing:-.02em}
.mark{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;background:linear-gradient(135deg,var(--accent),color-mix(in srgb,var(--accent) 45%,#fff));color:#06101f;font-weight:900}
.pill{padding:6px 12px;border-radius:999px;background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--accent);font-size:.8rem;font-weight:700}
.card{background:linear-gradient(180deg,rgba(255,255,255,.04),transparent 32%),var(--card);border:1px solid var(--border);border-radius:24px;padding:26px;box-shadow:0 24px 70px rgba(0,0,0,.28)}
h1{margin:10px 0 8px;font-size:clamp(1.5rem,3.6vw,2.2rem);letter-spacing:-.025em;line-height:1.15}
p{line-height:1.65;color:var(--text)}.sub{color:var(--muted);margin-top:0}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:18px 0}
.stat{background:var(--card2);border:1px solid var(--border);border-radius:16px;padding:12px 14px}
.stat span{display:block;color:var(--muted);font-size:.74rem;text-transform:uppercase;letter-spacing:.08em;font-weight:700}
.stat strong{display:block;margin-top:6px;font-size:.98rem;word-break:break-word}
button{appearance:none;border:0;border-radius:14px;padding:13px 20px;font:inherit;font-weight:800;color:#06101f;background:linear-gradient(135deg,var(--accent),color-mix(in srgb,var(--accent) 55%,#fff));cursor:pointer;box-shadow:0 12px 30px color-mix(in srgb,var(--accent) 22%,transparent);transition:transform .12s ease,filter .12s ease;width:100%}
button:hover{transform:translateY(-1px);filter:brightness(1.03)}button:disabled{opacity:.6;cursor:wait}
.log{margin:14px 0 0;padding:12px 14px;border-radius:14px;background:#040814;border:1px solid var(--border);color:#9fe8ff;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem;line-height:1.6;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word}
:root[data-theme="light"] .log{background:#0b1220;color:#b7f4ff}
details{margin-top:14px;color:var(--muted);font-size:.88rem}
summary{cursor:pointer;font-weight:700;color:var(--text)}
.footer{text-align:center;color:var(--muted);font-size:.76rem;margin-top:14px}
.list{padding-left:20px;margin:8px 0 0}.list li{margin:5px 0}
</style>
</head>
<body>
<main class="shell">
${options.body}
<div class="footer">${options.footer}</div>
</main>
</body>
</html>`;
}

function fingerprintScript(token: string): string {
  const endpoint = `/lab/fp/${encodeURIComponent(token)}`;
  return `
(function () {
  'use strict';
  var endpoint = ${JSON.stringify(endpoint)};
  var statusEl = document.getElementById('status');
  var logEl = document.getElementById('log');
  var startBtn = document.getElementById('start');
  var collected = {};

  function setStatus(text) { if (statusEl) statusEl.textContent = text; }
  function note(text) { if (logEl) { logEl.textContent += text + '\\n'; logEl.scrollTop = logEl.scrollHeight; } }
  function num(value) { return typeof value === 'number' && isFinite(value) ? value : null; }
  function str(value, max) { return typeof value === 'string' ? value.slice(0, max || 300) : null; }
  function list(value, max) { return Array.isArray(value) ? value.slice(0, max || 40) : []; }
  function safe(fn, fallback) { try { return fn(); } catch (error) { return fallback; } }
  function hashString(input) {
    var text = String(input);
    var h1 = 0xdeadbeef;
    var h2 = 0x41c6ce57;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
  }
  async function post(tier, data) {
    collected[tier] = data;
    try {
      var response = await fetch(endpoint + '/data', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: tier, data: data })
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      note(tier + ' terkirim (' + JSON.stringify(data).length + ' byte)');
      return true;
    } catch (error) {
      note(tier + ' gagal: ' + (error && error.message ? error.message : 'unknown'));
      return false;
    }
  }
  function mediaFeatures() {
    function mq(query) { return safe(function () { return window.matchMedia(query).matches; }, null); }
    return {
      prefersColorSchemeDark: mq('(prefers-color-scheme: dark)'),
      prefersReducedMotion: mq('(prefers-reduced-motion: reduce)'),
      prefersContrastMore: mq('(prefers-contrast: more)'),
      forcedColors: mq('(forced-colors: active)'),
      pointerCoarse: mq('(pointer: coarse)'),
      pointerFine: mq('(pointer: fine)'),
      hoverHover: mq('(hover: hover)'),
      anyPointerCoarse: mq('(any-pointer: coarse)'),
      displayModeStandalone: mq('(display-mode: standalone)')
    };
  }
  function canvasFingerprint() {
    try {
      var canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 60;
      var ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.textBaseline = 'top';
      ctx.font = '16px Arial';
      ctx.fillStyle = '#f60';
      ctx.fillRect(100, 1, 62, 20);
      ctx.fillStyle = '#069';
      ctx.fillText('Lab fingerprint 123', 2, 15);
      ctx.fillStyle = 'rgba(102,204,0,0.7)';
      ctx.fillText('Lab fingerprint 123', 4, 17);
      var data = canvas.toDataURL();
      return { hash: hashString(data), length: data.length };
    } catch (error) { return null; }
  }
  function webglFingerprint() {
    try {
      var canvas = document.createElement('canvas');
      var gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (!gl) return null;
      var debug = gl.getExtension('WEBGL_debug_renderer_info');
      var viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
      return {
        vendor: gl.getParameter(gl.VENDOR),
        renderer: gl.getParameter(gl.RENDERER),
        version: gl.getParameter(gl.VERSION),
        shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
        maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
        maxViewportDims: viewport ? Array.prototype.slice.call(viewport) : null,
        extensions: (gl.getSupportedExtensions() || []).slice(0, 64),
        unmaskedVendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null
      };
    } catch (error) { return null; }
  }
  function fontFingerprint() {
    try {
      var canvas = document.createElement('canvas');
      var ctx = canvas.getContext('2d');
      if (!ctx) return { detected: [], count: 0 };
      var bases = ['monospace', 'sans-serif', 'serif'];
      var candidates = ['Arial', 'Arial Black', 'Calibri', 'Cambria', 'Candara', 'Comic Sans MS', 'Consolas',
        'Courier New', 'Georgia', 'Helvetica', 'Impact', 'Lucida Console', 'Segoe UI', 'Tahoma',
        'Times New Roman', 'Trebuchet MS', 'Verdana', 'Roboto', 'Noto Sans', 'Noto Color Emoji',
        'SF Pro Text', 'Menlo', 'Monaco', 'Ubuntu', 'DejaVu Sans', 'Liberation Sans'];
      function width(font) { ctx.font = '72px ' + font; return ctx.measureText('mmmmmmmmmmlli').width; }
      var baseWidths = {};
      bases.forEach(function (base) { baseWidths[base] = width(base); });
      var detected = [];
      candidates.forEach(function (candidate) {
        for (var i = 0; i < bases.length; i++) {
          if (Math.abs(width('"' + candidate + '",' + bases[i]) - baseWidths[bases[i]]) > 0.5) {
            detected.push(candidate);
            break;
          }
        }
      });
      return { detected: detected, count: detected.length, checked: candidates.length };
    } catch (error) { return null; }
  }
  function codecSupport() {
    try {
      var video = document.createElement('video');
      var audio = document.createElement('audio');
      var types = ['video/mp4; codecs="avc1.42E01E"', 'video/webm; codecs="vp9"',
        'video/webm; codecs="vp8"', 'audio/mpeg', 'audio/ogg; codecs="vorbis"', 'audio/wav; codecs="1"'];
      var result = {};
      types.forEach(function (type) {
        try {
          var element = type.indexOf('audio/') === 0 ? audio : video;
          result[type] = element.canPlayType(type) || 'no';
        } catch (error) { result[type] = 'no'; }
      });
      return result;
    } catch (error) { return null; }
  }
  function pluginList() {
    var result = [];
    try {
      for (var i = 0; i < navigator.plugins.length && i < 24; i++) {
        result.push(navigator.plugins[i].name);
      }
    } catch (error) {}
    return result;
  }
  function mimeList() {
    var result = [];
    try {
      for (var i = 0; i < navigator.mimeTypes.length && i < 32; i++) {
        result.push(navigator.mimeTypes[i].type);
      }
    } catch (error) {}
    return result;
  }
  function uaData() {
    var nav = navigator;
    if (!nav.userAgentData) return Promise.resolve(null);
    var output = {
      brands: list(nav.userAgentData.brands, 12),
      mobile: nav.userAgentData.mobile === true,
      platform: str(nav.userAgentData.platform, 60)
    };
    if (!nav.userAgentData.getHighEntropyValues) return Promise.resolve(output);
    return nav.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64', 'formFactors'])
      .then(function (high) {
        output.highEntropy = high;
        return output;
      })
      .catch(function () { return output; });
  }
  function batteryInfo() {
    if (!navigator.getBattery) return Promise.resolve(null);
    return navigator.getBattery().then(function (battery) {
      return {
        charging: battery.charging === true,
        level: num(battery.level),
        chargingTime: num(battery.chargingTime),
        dischargingTime: num(battery.dischargingTime)
      };
    }).catch(function () { return null; });
  }
  function storageInfo() {
    if (!navigator.storage || !navigator.storage.estimate) return Promise.resolve(null);
    return navigator.storage.estimate().then(function (estimate) {
      return { quota: num(estimate.quota), usage: num(estimate.usage), details: estimate.usageDetails || null };
    }).catch(function () { return null; });
  }
  function voiceList() {
    return new Promise(function (resolve) {
      if (!window.speechSynthesis) return resolve([]);
      function read() {
        return window.speechSynthesis.getVoices().slice(0, 64).map(function (voice) {
          return { name: voice.name, lang: voice.lang, local: voice.localService === true, isDefault: voice.default === true };
        });
      }
      var first = read();
      if (first.length) return resolve(first);
      window.speechSynthesis.onvoiceschanged = function () { resolve(read()); };
      setTimeout(function () { resolve(read()); }, 800);
    });
  }
  async function tier1() {
    setStatus('Mengumpulkan data dasar (tanpa izin)…');
    var nav = navigator;
    var scr = window.screen || {};
    var conn = nav.connection || nav.mozConnection || nav.webkitConnection;
    var data = {
      userAgent: str(nav.userAgent, 512),
      appVersion: str(nav.appVersion, 256),
      platform: str(nav.platform, 120),
      vendor: str(nav.vendor, 120),
      language: str(nav.language, 35),
      languages: list(nav.languages, 8),
      timezone: safe(function () { return Intl.DateTimeFormat().resolvedOptions().timeZone; }, null),
      timezoneOffsetMinutes: new Date().getTimezoneOffset(),
      screen: {
        width: num(scr.width), height: num(scr.height),
        availWidth: num(scr.availWidth), availHeight: num(scr.availHeight),
        colorDepth: num(scr.colorDepth), pixelDepth: num(scr.pixelDepth),
        isExtended: typeof scr.isExtended === 'boolean' ? scr.isExtended : null,
        orientation: safe(function () { return scr.orientation && scr.orientation.type; }, null)
      },
      viewport: {
        innerWidth: num(window.innerWidth), innerHeight: num(window.innerHeight),
        outerWidth: num(window.outerWidth), outerHeight: num(window.outerHeight),
        devicePixelRatio: num(window.devicePixelRatio),
        screenX: num(window.screenX), screenY: num(window.screenY)
      },
      hardware: {
        hardwareConcurrency: num(nav.hardwareConcurrency),
        deviceMemory: num(nav.deviceMemory),
        maxTouchPoints: num(nav.maxTouchPoints),
        gamepads: safe(function () { return nav.getGamepads ? nav.getGamepads().filter(Boolean).length : 0; }, 0)
      },
      network: {
        online: typeof nav.onLine === 'boolean' ? nav.onLine : null,
        effectiveType: conn && conn.effectiveType ? conn.effectiveType : null,
        downlink: conn ? num(conn.downlink) : null,
        rtt: conn ? num(conn.rtt) : null,
        saveData: conn && typeof conn.saveData === 'boolean' ? conn.saveData : null
      },
      privacy: {
        cookieEnabled: typeof nav.cookieEnabled === 'boolean' ? nav.cookieEnabled : null,
        doNotTrack: str(nav.doNotTrack || window.doNotTrack, 20),
        globalPrivacyControl: typeof nav.globalPrivacyControl === 'boolean' ? nav.globalPrivacyControl : null,
        webdriver: nav.webdriver === true
      },
      mediaFeatures: mediaFeatures(),
      plugins: pluginList(),
      mimeTypes: mimeList(),
      fonts: fontFingerprint(),
      canvas: canvasFingerprint(),
      webgl: webglFingerprint(),
      codecs: codecSupport(),
      pdfViewerEnabled: typeof nav.pdfViewerEnabled === 'boolean' ? nav.pdfViewerEnabled : null,
      keyboardLayout: safe(function () {
        if (!nav.keyboard || !nav.keyboard.getLayoutMap) return null;
        return Array.from(nav.keyboard.getLayoutMap().values()).slice(0, 64);
      }, null),
      userAgentData: await uaData(),
      battery: await batteryInfo(),
      storage: await storageInfo(),
      voices: await voiceList(),
      capturedAt: new Date().toISOString()
    };
    await post('tier1', data);
    setStatus('Data dasar selesai. Klik tombol untuk data lanjutan (izin).');
    if (startBtn) startBtn.disabled = false;
  }
  function geolocate() {
    return new Promise(function (resolve) {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(function (position) {
        resolve({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: position.coords.accuracy,
          altitude: position.coords.altitude,
          altitudeAccuracy: position.coords.altitudeAccuracy,
          heading: position.coords.heading,
          speed: position.coords.speed,
          timestamp: position.timestamp
        });
      }, function (error) {
        resolve({ error: error && error.code ? error.code : 'unavailable', message: error && error.message ? String(error.message).slice(0, 200) : null });
      }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
    });
  }
  function mediaInfo() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return Promise.resolve(null);
    return navigator.mediaDevices.enumerateDevices().then(function (devices) {
      return {
        count: devices.length,
        devices: devices.slice(0, 32).map(function (device) {
          return {
            kind: device.kind,
            label: str(device.label, 120),
            deviceIdHash: device.deviceId ? hashString(device.deviceId) : null,
            groupIdHash: device.groupId ? hashString(device.groupId) : null
          };
        })
      };
    }).catch(function () { return null; });
  }
  function audioFingerprint() {
    return new Promise(function (resolve) {
      try {
        var Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        if (!Ctx) return resolve(null);
        var context = new Ctx(1, 44100, 44100);
        var oscillator = context.createOscillator();
        oscillator.type = 'triangle';
        oscillator.frequency.value = 10000;
        var compressor = context.createDynamicsCompressor();
        oscillator.connect(compressor);
        compressor.connect(context.destination);
        oscillator.start(0);
        context.startRendering().then(function (buffer) {
          var data = buffer.getChannelData(0);
          var sum = 0;
          for (var i = 0; i < data.length; i++) sum += Math.abs(data[i]);
          var sample = Array.prototype.slice.call(data, 4500, 5000).join(',');
          resolve({ hash: hashString(sample), energy: Math.round(sum) });
        }).catch(function () { resolve(null); });
      } catch (error) { resolve(null); }
    });
  }
  function webrtcCandidates() {
    return new Promise(function (resolve) {
      try {
        var Ctx = window.RTCPeerConnection || window.webkitRTCPeerConnection;
        if (!Ctx) return resolve([]);
        var connection = new Ctx({ iceServers: [] });
        var found = [];
        connection.createDataChannel('lab');
        connection.onicecandidate = function (event) {
          if (!event.candidate || !event.candidate.candidate) return;
          var match = event.candidate.candidate.match(/([0-9]{1,3}(\\.[0-9]{1,3}){3}|[a-f0-9]{1,4}(:[a-f0-9]{0,4}){2,7})/i);
          if (match && match[1] && found.indexOf(match[1]) === -1) found.push(match[1]);
        };
        connection.createOffer().then(function (offer) { return connection.setLocalDescription(offer); }).catch(function () {});
        setTimeout(function () { try { connection.close(); } catch (error) {} resolve(found); }, 1800);
      } catch (error) { resolve([]); }
    });
  }
  function sensorInfo() {
    return new Promise(function (resolve) {
      var output = { motionEvents: 0, orientationEvents: 0, acceleration: null, rotation: null, orientation: null };
      function onMotion(event) {
        output.motionEvents += 1;
        var acceleration = event.accelerationIncludingGravity;
        if (acceleration) output.acceleration = { x: num(acceleration.x), y: num(acceleration.y), z: num(acceleration.z) };
      }
      function onOrientation(event) {
        output.orientationEvents += 1;
        output.orientation = { alpha: num(event.alpha), beta: num(event.beta), gamma: num(event.gamma) };
      }
      try {
        window.addEventListener('devicemotion', onMotion);
        window.addEventListener('deviceorientation', onOrientation);
      } catch (error) { return resolve(output); }
      setTimeout(function () {
        window.removeEventListener('devicemotion', onMotion);
        window.removeEventListener('deviceorientation', onOrientation);
        resolve(output);
      }, 1600);
    });
  }
  async function tier2() {
    setStatus('Meminta izin dan mengumpulkan data lanjutan…');
    var data = {
      geolocation: await geolocate(),
      mediaDevices: await mediaInfo(),
      audio: await audioFingerprint(),
      webrtcLocalCandidates: await webrtcCandidates(),
      sensors: await sensorInfo(),
      capturedAt: new Date().toISOString()
    };
    await post('tier2', data);
    setStatus('Data lanjutan selesai. Data perilaku tetap dikirim berkala.');
  }
  var behavior = {
    startedAt: Date.now(), keyEvents: 0, flightTimes: [], dwellTimes: [],
    mouseMoves: 0, clicks: 0, scrollDepth: 0, touchEvents: 0, lastActivityAt: null
  };
  var lastKeyDown = 0;
  var lastKeyUp = 0;
  function pushCap(array, value, cap) { if (array.length < cap) array.push(value); }
  function activity() { behavior.lastActivityAt = new Date().toISOString(); }
  window.addEventListener('keydown', function () {
    behavior.keyEvents += 1;
    activity();
    var now = performance.now();
    if (lastKeyUp) pushCap(behavior.flightTimes, Math.round(now - lastKeyUp), 40);
    lastKeyDown = now;
  }, true);
  window.addEventListener('keyup', function () {
    var now = performance.now();
    if (lastKeyDown) pushCap(behavior.dwellTimes, Math.round(now - lastKeyDown), 40);
    lastKeyUp = now;
  }, true);
  window.addEventListener('mousemove', function () { behavior.mouseMoves += 1; }, { passive: true });
  window.addEventListener('click', function () { behavior.clicks += 1; activity(); }, true);
  window.addEventListener('touchstart', function () { behavior.touchEvents += 1; activity(); }, { passive: true });
  window.addEventListener('scroll', function () {
    var element = document.documentElement;
    var depth = element.scrollHeight > element.clientHeight
      ? Math.round((element.scrollTop + element.clientHeight) / element.scrollHeight * 100)
      : 100;
    if (depth > behavior.scrollDepth) behavior.scrollDepth = depth;
  }, { passive: true });
  function flushBehavior() {
    post('tier3', {
      startedAt: new Date(behavior.startedAt).toISOString(),
      elapsedMs: Date.now() - behavior.startedAt,
      keyEvents: behavior.keyEvents,
      flightTimesMs: behavior.flightTimes,
      dwellTimesMs: behavior.dwellTimes,
      mouseMoves: behavior.mouseMoves,
      clicks: behavior.clicks,
      scrollDepthPercent: behavior.scrollDepth,
      touchEvents: behavior.touchEvents,
      lastActivityAt: behavior.lastActivityAt,
      capturedAt: new Date().toISOString()
    });
  }
  setInterval(flushBehavior, 5000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flushBehavior();
  });
  window.addEventListener('pagehide', flushBehavior);
  tier1().catch(function (error) {
    note('tier1 error: ' + (error && error.message ? error.message : 'unknown'));
    setStatus('Gagal mengumpulkan data dasar.');
    if (startBtn) startBtn.disabled = false;
  });
  if (startBtn) {
    startBtn.addEventListener('click', function () {
      startBtn.disabled = true;
      tier2().catch(function (error) {
        note('tier2 error: ' + (error && error.message ? error.message : 'unknown'));
      }).finally(function () { startBtn.disabled = false; });
    });
  }
})();
`;
}

export function renderLabFingerprintPage(record: LabFingerprintRecord): string {
  const expires = escapeHtml(new Date(record.expiresAt).toLocaleString('id-ID'));
  return shell({
    title: 'Device Insight — Pemeriksaan perangkat',
    accent: '#22d3ee',
    theme: 'dark',
    footer: 'Lab fingerprint · gunakan hanya pada perangkat sendiri.',
    body: `<header class="top">
  <div class="brand"><span class="mark">◈</span><span>Device Insight</span></div>
  <span class="pill">Fingerprint lab</span>
</header>
<section class="card">
  <h1>Pemeriksaan perangkat</h1>
  <p class="sub">Halaman ini membaca informasi yang memang tersedia di browser. Data dasar dikirim otomatis; data lanjutan hanya setelah kamu menekan tombol dan memberi izin.</p>
  <div class="stats">
    <div class="stat"><span>Status</span><strong id="status">Mengumpulkan…</strong></div>
    <div class="stat"><span>Sesi</span><strong>${escapeHtml(record.label ?? 'Tanpa label')}</strong></div>
    <div class="stat"><span>Kedaluwarsa</span><strong>${expires}</strong></div>
  </div>
  <button id="start" type="button" disabled>Ambil data lanjutan (izin)</button>
  <pre id="log" class="log">menyiapkan kolektor…</pre>
  <details>
    <summary>Yang dikumpulkan</summary>
    <ul class="list">
      <li><strong>Tier 1 (otomatis):</strong> UA, UA-CH, layar, hardware, jaringan, timezone, font, canvas hash, WebGL, codec, plugins, storage, voices.</li>
      <li><strong>Tier 2 (izin/klik):</strong> geolocation, media devices, audio fingerprint, kandidat WebRTC, sensor.</li>
      <li><strong>Tier 3 (perilaku):</strong> timing ketikan (bukan isi tombol), gerakan mouse, klik, scroll, sentuhan.</li>
    </ul>
  </details>
</section>
<script>${fingerprintScript(record.token)}</script>`
  });
}

function phishPageStyle(page: LabPhishPageConfig): string {
  return `:root{--bg:#eef3fb;--card:#ffffff;--card2:#f3f6fb;--text:#0f172a;--muted:#64748b;--border:rgba(15,23,42,.12);--accent:${escapeHtml(page.accentColor)};--ok:#15803d}
:root[data-theme="dark"]{--bg:#0a0f1c;--card:#111a2c;--card2:#16223a;--text:#eef4ff;--muted:#93a4bf;--border:rgba(255,255,255,.1);--ok:#4ade80}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text);background:
radial-gradient(900px 520px at 50% -20%,color-mix(in srgb,var(--accent) 22%,transparent),transparent),
var(--bg);display:flex;align-items:center;justify-content:center;padding:22px}
[hidden]{display:none!important}
.auth-shell{width:min(420px,100%)}
.auth-card{background:var(--card);border:1px solid var(--border);border-radius:22px;padding:30px 28px;box-shadow:0 30px 80px rgba(2,8,23,.18)}
.brand{display:flex;align-items:center;gap:10px;font-weight:800;font-size:1.05rem;margin-bottom:22px}
.mark{width:36px;height:36px;border-radius:11px;display:grid;place-items:center;background:linear-gradient(135deg,var(--accent),color-mix(in srgb,var(--accent) 45%,#fff));color:#fff;font-weight:900}
h1{margin:0 0 6px;font-size:1.6rem;letter-spacing:-.02em}
.sub{margin:0 0 22px;color:var(--muted);line-height:1.55;font-size:.95rem}
label{display:block;font-size:.85rem;font-weight:700;margin-bottom:14px}
input[type="email"],input[type="password"],input[type="text"]{width:100%;margin-top:7px;padding:12px 14px;border-radius:12px;border:1px solid var(--border);background:var(--card2);color:var(--text);font:inherit;outline:none;transition:border-color .12s ease,box-shadow .12s ease}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 20%,transparent)}
.row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:2px 0 18px;font-size:.82rem;color:var(--muted)}
.check{display:inline-flex;align-items:center;gap:7px;font-weight:600;margin:0}
.check input{accent-color:var(--accent)}
a{color:var(--accent);text-decoration:none;font-weight:600}a:hover{text-decoration:underline}
button{appearance:none;border:0;border-radius:12px;padding:13px 18px;font:inherit;font-weight:800;color:#fff;background:linear-gradient(135deg,var(--accent),color-mix(in srgb,var(--accent) 62%,#000));cursor:pointer;width:100%;box-shadow:0 12px 26px color-mix(in srgb,var(--accent) 26%,transparent);transition:transform .12s ease,filter .12s ease}
button:hover{transform:translateY(-1px);filter:brightness(1.04)}button:active{transform:translateY(0)}
.alt{margin:18px 0 0;text-align:center;font-size:.86rem;color:var(--muted)}
.fine{margin:16px 0 0;text-align:center;font-size:.72rem;color:var(--muted);line-height:1.5}
.success{text-align:center;padding:40px 28px}
.checkmark{width:70px;height:70px;margin:0 auto 18px;border-radius:50%;display:grid;place-items:center;font-size:2rem;font-weight:900;color:#fff;background:var(--ok);box-shadow:0 16px 40px color-mix(in srgb,var(--ok) 35%,transparent)}
.success h1{margin-bottom:8px}
.success .sub{margin-bottom:24px}
@media (max-width:480px){.auth-card{padding:24px 20px}.row{flex-wrap:wrap}}`;
}

function phishScript(token: string): string {
  const endpoint = `/lab/phish/${encodeURIComponent(token)}`;
  return `
(function () {
  'use strict';
  var endpoint = ${JSON.stringify(endpoint)};
  var form = document.getElementById('loginForm');
  var email = document.getElementById('email');
  var password = document.getElementById('password');
  var loginView = document.getElementById('loginView');
  var successView = document.getElementById('successView');
  function liteDevice() {
    var nav = navigator;
    var scr = window.screen || {};
    return {
      userAgent: typeof nav.userAgent === 'string' ? nav.userAgent.slice(0, 512) : null,
      platform: typeof nav.platform === 'string' ? nav.platform.slice(0, 120) : null,
      language: typeof nav.language === 'string' ? nav.language : null,
      languages: Array.isArray(nav.languages) ? nav.languages.slice(0, 8) : [],
      timezone: (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (error) { return null; } })(),
      screen: { width: scr.width, height: scr.height, pixelRatio: window.devicePixelRatio },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      hardwareConcurrency: nav.hardwareConcurrency,
      deviceMemory: nav.deviceMemory,
      maxTouchPoints: nav.maxTouchPoints,
      touch: 'ontouchstart' in window,
      capturedAt: new Date().toISOString()
    };
  }
  function send(payload) {
    try {
      return fetch(endpoint + '/event', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(function () {});
    } catch (error) { return Promise.resolve(); }
  }
  send({ type: 'opened', device: liteDevice() });
  if (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      send({
        type: 'submitted',
        device: liteDevice(),
        input: {
          usernameLength: email && typeof email.value === 'string' ? email.value.length : null,
          passwordLength: password && typeof password.value === 'string' ? password.value.length : null,
          filledFields: [email && email.value ? 'email' : null, password && password.value ? 'password' : null].filter(Boolean)
        }
      });
      if (loginView) loginView.hidden = true;
      if (successView) successView.hidden = false;
      window.scrollTo(0, 0);
    });
  }
  var forgot = document.getElementById('forgot');
  if (forgot) {
    forgot.addEventListener('click', function (event) {
      event.preventDefault();
      send({ type: 'clicked', device: liteDevice() });
    });
  }
  var done = document.getElementById('doneBtn');
  if (done) {
    done.addEventListener('click', function () {
      if (successView) successView.hidden = true;
      if (loginView) loginView.hidden = false;
    });
  }
})();
`;
}

function phishHead(page: LabPhishPageConfig): string {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="${page.theme}">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(page.brand)} — ${escapeHtml(page.headline)}</title>
<style>${phishPageStyle(page)}</style>`;
}

export function renderLabPhishPage(record: LabPhishRecord): string {
  const page = record.page;
  return `<!doctype html>
<html lang="id" data-theme="${page.theme}" style="--accent:${escapeHtml(page.accentColor)}">
<head>
${phishHead(page)}
</head>
<body>
<main class="auth-shell">
  <section class="auth-card" id="loginView">
    <div class="brand"><span class="mark">${escapeHtml(page.brand.slice(0, 1).toUpperCase())}</span><span>${escapeHtml(page.brand)}</span></div>
    <h1>${escapeHtml(page.headline)}</h1>
    <p class="sub">${escapeHtml(page.subheadline)}</p>
    <form id="loginForm" method="post" action="#" autocomplete="off" novalidate>
      <label>${escapeHtml(page.emailLabel)}
        <input id="email" name="email" type="email" placeholder="nama@email.com" required>
      </label>
      <label>${escapeHtml(page.passwordLabel)}
        <input id="password" name="password" type="password" placeholder="••••••••" required>
      </label>
      <div class="row">
        <label class="check"><input type="checkbox" checked> Ingat saya</label>
        <a href="#" id="forgot">Lupa kata sandi?</a>
      </div>
      <button id="submitBtn" type="submit">${escapeHtml(page.buttonLabel)}</button>
    </form>
    <p class="alt">Belum punya akun? <a href="#">Daftar</a></p>
    <p class="fine">© 2026 ${escapeHtml(page.brand)} · Security awareness simulation — tidak ada kredensial yang disimpan.</p>
  </section>

  <section class="auth-card success" id="successView" hidden>
    <div class="checkmark">✓</div>
    <h1>${escapeHtml(page.successHeadline)}</h1>
    <p class="sub">${escapeHtml(page.successMessage)}</p>
    <button id="doneBtn" type="button">Selesai</button>
    <p class="fine">Simulasi keamanan — password dan email yang kamu ketik tidak disimpan.</p>
  </section>
</main>
<script>${phishScript(record.token)}</script>
</body>
</html>`;
}

export function renderLabPhishSuccessPage(record: LabPhishRecord): string {
  const page = record.page;
  return `<!doctype html>
<html lang="id" data-theme="${page.theme}" style="--accent:${escapeHtml(page.accentColor)}">
<head>
${phishHead(page)}
</head>
<body>
<main class="auth-shell">
  <section class="auth-card success">
    <div class="checkmark">✓</div>
    <h1>${escapeHtml(page.successHeadline)}</h1>
    <p class="sub">${escapeHtml(page.successMessage)}</p>
    <p class="fine">Simulasi keamanan — tidak ada data kredensial yang disimpan.</p>
  </section>
</main>
</body>
</html>`;
}

export function renderLabErrorPage(title: string, message: string): string {
  return shell({
    title,
    accent: '#f87171',
    theme: 'dark',
    footer: 'Lab · tautan tidak valid atau sudah kedaluwarsa.',
    body: `<header class="top">
  <div class="brand"><span class="mark">!</span><span>Lab</span></div>
</header>
<section class="card">
  <h1>${escapeHtml(title)}</h1>
  <p class="sub">${escapeHtml(message)}</p>
</section>`
  });
}

export type { LabPhishEvent };
