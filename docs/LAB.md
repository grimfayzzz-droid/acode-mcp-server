# Lab: Fingerprint & Phishing Simulation

Modul `lab` terpisah dari `seeker`. Tujuannya untuk belajar mekanisme **client-side
fingerprinting** dan **phishing** di perangkat sendiri. Store, tool, dan halaman
berdiri sendiri supaya eksperimen lab tidak tercampur dengan link consent seeker.

> **Batas aman.** Halaman simulasi login hanya mencatat *event* (dibuka, diklik,
> disubmit) dan **panjang** isian. Nilai email/password **tidak pernah diterima
> atau disimpan**. Halaman selalu menampilkan notice simulasi. Gunakan hanya di
> perangkat sendiri atau target yang memberi izin.

---

## 1. Tool

| Tool | Permission | Fungsi |
| :--- | :--- | :--- |
| `lab_fingerprint_publish` | `web.inspect` | Membuat halaman fingerprint + URL publik. |
| `lab_fingerprint_status` | `web.inspect` | Hasil tier1/tier2/tier3 + metadata request server. |
| `lab_fingerprint_list` | `web.inspect` | Daftar semua halaman fingerprint milik client. |
| `lab_phish_publish` | `web.inspect` | Membuat halaman simulasi login generik. |
| `lab_phish_status` | `web.inspect` | Event simulasi + panjang isian + device. |
| `lab_phish_list` | `web.inspect` | Daftar semua simulasi milik client. |

Semua tool hanya terdaftar kalau client punya `web.inspect`.

---

## 2. Fingerprint lab

### Tier 1 — otomatis, tanpa izin
- `userAgent`, `appVersion`, `platform`, `vendor`, bahasa & locale
- **UA Client Hints** (`userAgentData` + high entropy: architecture, bitness,
  model, platformVersion, fullVersionList, wow64, formFactors)
- timezone + offset
- layar: width/height, avail, colorDepth, pixelDepth, orientation, isExtended
- viewport, devicePixelRatio, posisi window
- hardware: `hardwareConcurrency`, `deviceMemory`, `maxTouchPoints`, gamepad
- jaringan: online, effectiveType, downlink, rtt, saveData
- privacy: cookieEnabled, doNotTrack, globalPrivacyControl, `navigator.webdriver`
- CSS media features (color scheme, reduced motion, pointer, hover, dll.)
- plugins & MIME types
- **font enumeration** (deteksi font terpasang)
- **canvas fingerprint** (hash, bukan data URL)
- **WebGL** vendor/renderer/extension/limit
- codec support, PDF viewer, keyboard layout
- storage estimate, battery, speechSynthesis voices

### Tier 2 — butuh klik / izin
- **geolocation** (lat/long/accuracy/altitude/heading/speed)
- **media devices** (`enumerateDevices`, label hanya kalau diizinkan)
- **audio fingerprint** (OfflineAudioContext)
- kandidat **WebRTC** lokal (tanpa STUN eksternal)
- **sensor** (devicemotion / deviceorientation)

### Tier 3 — perilaku
- timing ketikan (dwell/flight, **bukan isi tombol**)
- jumlah gerakan mouse, klik, sentuhan
- scroll depth
- elapsed time & last activity
- dikirim berkala tiap 5 detik dan saat halaman disembunyikan/ditutup

Contoh:

```json
{
  "label": "HP sendiri",
  "ttlMs": 3600000
}
```

Lalu buka `url` di perangkat sendiri dan cek dengan `lab_fingerprint_status`.

---

## 3. Simulasi phishing

Halaman login generik (brand fiktif, bisa dikustom) dengan tampilan seperti
website biasa. Setelah submit, tampil halaman **"Verifikasi berhasil"**.

Yang dikirim browser saat submit:

```json
{
  "type": "submitted",
  "device": { "platform": "Android 14", "screen": { "width": 1080 } },
  "input": {
    "usernameLength": 18,
    "passwordLength": 12,
    "filledFields": ["email", "password"]
  }
}
```

Yang **tidak** dikirim: nilai email, nilai password, cookie, token sesi.
Field mentah seperti `password` di body diabaikan oleh server.

Contoh publish:

```json
{
  "label": "Simulasi login",
  "ttlMs": 3600000,
  "page": {
    "brand": "Nexa Cloud",
    "headline": "Masuk ke akun",
    "subheadline": "Gunakan email dan kata sandi akun kamu.",
    "buttonLabel": "Masuk",
    "successHeadline": "Verifikasi berhasil",
    "successMessage": "Akun kamu berhasil diverifikasi.",
    "accentColor": "#2563eb",
    "theme": "light"
  }
}
```

Event yang tercatat: `opened`, `clicked` (klik "lupa kata sandi"), `submitted`.

---

## 4. Endpoint publik

| Method | Path | Body | Fungsi |
| :--- | :--- | :--- | :--- |
| `GET` | `/lab/fp/:token` | — | Halaman fingerprint. |
| `POST` | `/lab/fp/:token/data` | `{ tier, data }` ≤ 96 KB | Simpan tier fingerprint. |
| `GET` | `/lab/phish/:token` | — | Halaman simulasi login. |
| `GET` | `/lab/phish/:token/success` | — | Halaman "verifikasi berhasil". |
| `POST` | `/lab/phish/:token/event` | `{ type, device?, input? }` ≤ 32 KB | Catat event. |

Endpoint tulis punya rate limit per alamat (default 180 request/menit untuk lab).
Token berlaku 1 jam (default), maksimal 24 jam, maksimal 64 record per jenis.

---

## 5. Batasan

- Data **in-memory**, hilang saat restart.
- Tidak ada persistensi ke disk.
- Tidak ada upload logo; brand hanya teks.
- Simulasi tidak pernah menyimpan kredensial — itu batas desain, bukan opsi.
- Halaman memakai `noindex,nofollow` dan notice simulasi.
- Untuk akses dari HP lain butuh `MCP_PUBLIC_BASE_URL` HTTPS (sama seperti seeker).

---

## 6. Tes cepat

```bash
cd /public/MCP/acode-mcp-server
npx vitest run tests/lab.test.ts
npm run typecheck
npm run build
```

Hindari `npm test` penuh di HP: Vitest membuat banyak worker dan bisa lama.
