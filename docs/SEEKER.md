# Seeker: Website Edit + Consent Geolocation

Fitur ini membuat halaman web sementara yang bisa diedit tampilannya (header, nav, tema, teks), lalu dibagikan lewat link publik. Fungsi utama seeker tetap berjalan: pengunjung bisa mengirim lokasi dan info perangkat **hanya setelah menekan tombol dan memberi izin**.

Semua data kembali ke server MCP dan bisa dibaca lewat tool `seeker_link_status` / `seeker_link_list`.

---

## 1. Prasyarat

- Node.js 22 (sesuai `engines` proyek).
- Client MCP punya permission `web.inspect`.
- Untuk diakses dari HP lain, server harus punya alamat publik HTTPS. Isi `MCP_PUBLIC_BASE_URL`, misalnya:

```env
MCP_PUBLIC_BASE_URL=https://xxxx.trycloudflare.com
```

Tanpa itu, link yang dibuat memakai `http://127.0.0.1:<port>` dan hanya bisa dibuka dari perangkat yang sama.

- Opsional untuk `seeker_geo`: API key Geoapify (gratis di <https://myprojects.geoapify.com/>). Simpan hanya di `.env`, jangan commit:

```env
MCP_GEOAPIFY_API_KEY=isi_key_geoapify_kamu
```

Key dipakai server-side, tidak pernah dikembalikan ke tool atau ditulis ke log. Tanpa key, `seeker_geo` tetap mengembalikan link Google Maps, tetapi tanpa koordinat. `api.geoapify.com` sudah masuk allowlist tujuan, jadi tidak perlu menambah `MCP_WEB_ALLOWED_HOSTS`.

Setelah mengubah `.env`, restart server (`npm run build && npm start`) supaya nilai baru terbaca.

> Browser hanya mengizinkan geolocation di secure context: `https://` atau `localhost`/`127.0.0.1`. Lewat IP LAN biasa (`http://192.168.x.x`) izin lokasi biasanya diblokir browser.

---

## 2. Menjalankan server

```bash
cd /public/MCP/acode-mcp-server
npm run build
npm start
```

Untuk development:

```bash
npm run dev
```

Pastikan client MCP yang dipakai (OpenCode/Codex) punya `web.inspect`. Contoh di file client:

```json
{
  "id": "opencode",
  "permissions": ["filesystem.read", "filesystem.search", "web.inspect"]
}
```

---

## 3. Tool yang tersedia

| Tool | Fungsi |
| :--- | :--- |
| `seeker_site_publish` | Membuat website seeker baru + `shareUrl` publik + `editUrl` privat. |
| `seeker_site_update` | Mengubah tampilan website tanpa mengubah `shareUrl`. |
| `seeker_link_list` | Ringkasan semua link milik client: status, lokasi, perangkat, Maps. |
| `seeker_link_status` | Status satu link: `pending`/`completed`, lokasi, perangkat. |
| `seeker_link_create` | Link consent lokasi sederhana (tanpa editor website). |
| `seeker_geo` | Geocoding alamat lewat Geoapify + link Maps. |

---

## 4. Cara publish website

Contoh argumen `seeker_site_publish`:

```json
{
  "label": "Cek perangkat karyawan",
  "ttlMs": 86400000,
  "site": {
    "pageTitle": "Cek Perangkat",
    "badge": "Aman · butuh izin",
    "headline": "Bantu cek perangkat ini",
    "subheadline": "Data dikirim hanya setelah kamu menekan tombol dan menyetujui izin browser.",
    "body": "Proses ini membutuhkan waktu kurang dari satu menit.",
    "buttonLabel": "Mulai cek",
    "footer": "Dijalankan lewat MCP Seeker",
    "accentColor": "#6ee7ff",
    "theme": "dark",
    "logoUrl": "https://example.com/logo.png",
    "nav": [
      { "label": "Bantuan", "href": "https://example.com/help" }
    ],
    "showMap": true,
    "collectDeviceInfo": true
  }
}
```

Respons berisi:

- `shareUrl` — link untuk dibagikan ke target.
- `editUrl` — link editor privat. **Jangan dibagikan.**
- `token` — dipakai untuk `seeker_site_update`, `seeker_link_status`, `seeker_link_list`.
- `mapUrl` — `null` sampai lokasi masuk.
- `location`, `device`, `site` — data terkini.

### Field tampilan

| Field | Batas | Keterangan |
| :--- | :--- | :--- |
| `pageTitle` | 1–80 | Judul tab/browser. |
| `badge` | ≤ 40 | Label kecil di atas headline. |
| `headline` | 1–120 | Judul utama. |
| `subheadline` | ≤ 280 | Kalimat penjelas. |
| `body` | ≤ 600 | Paragraf tambahan. |
| `buttonLabel` | 1–60 | Teks tombol kirim. |
| `footer` | ≤ 160 | Footer halaman. |
| `accentColor` | hex 6 digit | Contoh `#6ee7ff`. |
| `theme` | `dark` \| `light` | Tema halaman. |
| `logoUrl` | ≤ 500 | `http(s)` atau path root-relatif; `null` untuk tanpa logo. |
| `nav` | maks 8 item | `label` 1–40, `href` hanya `http(s)`, `/path`, atau `#anchor`. |
| `showMap` | boolean | Tampilkan link Google Maps di halaman hasil. |
| `collectDeviceInfo` | boolean | Izinkan pengunjung mengirim info perangkat. |

Semua teks di-escape. URL `javascript:` dan `//domain-lain` ditolak.

---

## 5. Alur lengkap

1. Publish lewat `seeker_site_publish`.
2. Buka `editUrl` kalau mau ubah tampilan. Perubahan langsung berlaku untuk `shareUrl` yang sama.
3. Bagikan `shareUrl` ke target.
4. Target membuka halaman, menekan tombol, lalu:
   - opsional mengirim info perangkat (kalau dicentang),
   - menyetujui izin lokasi browser.
5. Server mencatat data dan menulis ringkasan ke terminal.
6. Cek hasil dengan `seeker_link_status` atau `seeker_link_list`.

Setelah konfigurasi disimpan, terminal menampilkan ringkasan seperti:

```text
20:14:02  LOG    seeker site ready · https://xxxx.trycloudflare.com/seeker/AbC123
                  menunggu data dari target  maps: menunggu lokasi
20:15:31  LOG    seeker data · lokasi -6.914927, 107.6102367 (±12.5 m) · perangkat Android 14 · id-ID · 1080x2400 · Asia/Jakarta · 4g
                  https://xxxx.trycloudflare.com/seeker/AbC123  maps: https://www.google.com/maps?q=-6.914927,107.6102367
```

Edit key sengaja tidak ditulis ke log. Link edit hanya muncul di respons MCP.

---

## 6. Endpoint publik

| Method | Path | Body | Fungsi |
| :--- | :--- | :--- | :--- |
| `GET` | `/seeker/:token` | — | Halaman consent atau hasil. |
| `POST` | `/seeker/:token/location` | JSON koordinat ≤ 4 KB | Simpan lokasi (sekali pakai). |
| `POST` | `/seeker/:token/device` | JSON perangkat ≤ 8 KB | Simpan info perangkat, hanya jika `collectDeviceInfo` aktif. |
| `GET` | `/seeker/:token/edit?key=...` | — | Halaman editor. |
| `POST` | `/seeker/:token/edit` | `{ "key": "...", "site": {...} }` ≤ 16 KB | Simpan perubahan tampilan. |

Endpoint tulis punya rate limit per alamat (default 60 request/menit).

---

## 7. Data perangkat yang dikirim

Hanya setelah pengunjung mencentang dan menekan tombol:

- `userAgent`, `platform`, `language`, `languages`
- `timezone`
- `screenWidth`, `screenHeight`, `pixelRatio`
- `hardwareConcurrency`, `deviceMemoryGb`, `maxTouchPoints`
- `connectionType`
- `capturedAt`

Server membatasi panjang/nilai setiap field dan mengabaikan field asing. Server **tidak** menyimpan IP mentah, cookie, atau fingerprint canvas.

---

## 8. Keamanan & privasi

- `editUrl` memakai edit key terpisah dari token share. Tanpa key, halaman tidak bisa diubah.
- Semua field teks di-escape; nav/logo hanya boleh URL aman.
- Lokasi bersifat single-use: submit kedua ditolak `link_already_completed`.
- Info perangkat ditolak kalau `collectDeviceInfo: false`.
- Link punya TTL (default 24 jam untuk site, maksimal 7 hari) dan hilang saat server restart.
- Data disimpan **in-memory**; belum ada persistensi ke disk.
- Gunakan hanya untuk perangkat sendiri atau target yang memberi izin eksplisit.

---

## 9. Tes cepat

Tes fitur seeker saja (lebih cepat daripada seluruh suite):

```bash
cd /public/MCP/acode-mcp-server
npx vitest run tests/seeker-site.test.ts tests/seeker-link.test.ts tests/seeker-tools.test.ts
```

Build + typecheck:

```bash
npm run typecheck
npm run build
```

Jangan jalankan `npm test` di HP kalau tidak perlu: Vitest membuat 24 worker dan bisa memakan beberapa menit.

---

## 10. Batasan saat ini

- Link dan data hilang setelah restart (in-memory).
- Maksimal 64 link aktif; link tertua dihapus saat penuh.
- Editor belum punya login selain edit key.
- Preview editor hanya perkiraan; hasil final ada di halaman share.
- Info perangkat bersifat best-effort dan bisa tidak lengkap tergantung browser.
- Belum ada upload logo; logo memakai URL.
