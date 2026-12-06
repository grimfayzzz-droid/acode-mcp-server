# Prompt & Langkah Setup untuk AI Agent (fresh clone dari GitHub)

Dokumen ini berisi prompt siap tempel untuk diberikan ke AI agent (OpenCode/Codex/claude setelah `git clone`), supaya server dikonfigurasi **sama seperti instance kerja kita**, plus checklist yang dipakai agent saat mengerjakannya.

---

## 1. Prompt siap copy-paste

> **PERAN**
> Kamu adalah agen konfigurasi. Saya baru saja `git clone` repo `acode-mcp-server` dari GitHub. Tugasmu: membuat server ini siap jalan dengan konfigurasi yang sama seperti setup referensi kami. Jangan menebak-nebak nilai rahasia, dan jangan pernah commit file rahasia.
>
> **ATURAN WAJIB**
> 1. Baca dulu `README.md` bagian 2, 3, 4, 5, 6, 7, 8, 9, 10 dan `docs/opencode-config.example.json` / `docs/codex-config.example.toml`. Ikuti pola yang ada di sana.
> 2. Jangan pernah menampilkan, menyalin, atau meng-commit token/password asli ke file yang ter-track git. Cek `git status --short` sebelum selesai. File yang boleh berisi rahasia hanya `.env`, `.mcp/`, `.mcp-tokens.txt` (semuanya sudah di-`.gitignore`).
> 3. Jika ada file `.env`, `.mcp/clients.json`, atau `.mcp/web-targets.json` yang sudah berisi konfigurasi milik saya: **jangan timpa**. Tampilkan ringkasan (tanpa nilai rahasia) dan tanya dulu sebelum mengubah.
> 4. Untuk target website / kredensial login: jangan mengarang. Tanya saya dulu. Kalau saya tidak punya, buat file kosong/placeholder yang jelas dan beri tahu bahwa tool `web_*` tidak akan aktif sampai target diisi.
> 5. Semua perintah jalankan dari root repo. Bind server **hanya loopback** (`127.0.0.1`), jangan `0.0.0.0`.
>
> **TARGET KONFIGURASI (nilai referensi kami)**
> - Node `v22.x` + npm `10.x`, Alpine/Acode; jalankan `npm ci`, lalu `npm run build`.
> - `.env` (disalin dari `.env.example`):
>   `NODE_ENV=development`, `MCP_HOST=127.0.0.1`, `MCP_PORT=3333`, `MCP_ENDPOINT=/mcp`,
>   `MCP_REQUEST_SIZE_LIMIT=1mb`, `MCP_SESSION_TTL_MS=1800000`, `MCP_MAX_SESSIONS=32`,
>   `LOG_LEVEL=info`, `SHUTDOWN_TIMEOUT_MS=5000`,
>   `MCP_CLIENTS_FILE=./.mcp/clients.json`,
>   `MCP_WORKSPACE_ROOTS=default=.`,
>   `MCP_WEB_TARGETS_FILE=./.mcp/web-targets.json`,
>   `MCP_PUBLIC_BASE_URL` (opsional, HTTPS tunnel/domain untuk link seeker/lab),
>   `MCP_GEOAPIFY_API_KEY` (opsional, untuk `seeker_geo`; kosongkan kalau tidak ada).
>   `MCP_BEARER_TOKEN`: hapus/komentari kalau clients file dipakai, atau isi dengan token acak dari `openssl rand -hex 32`. Jangan biarkan placeholder dari `.env.example`.
> - Dua klien HTTP di `.mcp/clients.json`, keduanya workspace `default`, permission:
>   `filesystem.read,filesystem.search,filesystem.write,project.inspect,git.read,web.inspect,web.session,web.register`:
>   `codex` (nama "Codex CLI") dan `opencode` (nama "OpenCode").
> - STDIO: default saja (`MCP_STDIO_CLIENT_ID=opencode`, permission read/diagnostic default; **tanpa** write/git.write/terminal.execute/web.session).
> - Target web: opsional, isi hanya situs yang saya miliki/punya izin tertulis.
>
> **LANGKAH YANG HARUS KAMU LAKUKAN**
> 1. Cek versi runtime: `node -v && npm -v`. Jika bukan Node 22 / npm 10, laporkan dan beri perintah install yang benar untuk Alpine (`apk add --no-cache nodejs npm openssl`), jangan lanjut memaksa.
> 2. `cp .env.example .env`, lalu edit `.env` sesuai target di atas. Simpan rahasia hanya di file 0600.
> 3. `mkdir -p .mcp/logs` dan buat file target web dari `.mcp-web-targets.example.json` jika saya beri target; kalau tidak, buat file dengan struktur `{ "version": 1, "targets": [] }` dan jelaskan konsekuensinya.
> 4. Buat klien memakai helper (jangan tulis hash manual):
>    ```sh
>    node scripts/client-admin.mjs add codex \
>      --file ./.mcp/clients.json --name "Codex CLI" \
>      --permissions filesystem.read,filesystem.search,filesystem.write,project.inspect,git.read,web.inspect,web.session,web.register \
>      --workspaces default
>    node scripts/client-admin.mjs add opencode \
>      --file ./.mcp/clients.json --name "OpenCode" \
>      --permissions filesystem.read,filesystem.search,filesystem.write,project.inspect,git.read,web.inspect,web.session,web.register \
>      --workspaces default
>    node scripts/client-admin.mjs list --file ./.mcp/clients.json
>    ```
>    Simpan token mentah yang dicetak sekali itu ke `.mcp-tokens.txt` (mode `0600`, format `CODEX_TOKEN=...`, `OPENCODE_TOKEN=...`), dan tampilkan **hanya** substitutions/env-var name kepada saya, bukan nilai lengkapnya di ringkasan akhir.
> 5. `npm run check` (typecheck + test + build). Jika gagal, perbaiki atau laporkan kegagalan persis; jangan mengklaim sukses.
> 6. Jalankan server: `NODE_ENV=production npm start` untuk smoke test (atau `npm run dev` saat development), lalu verifikasi:
>    - `curl -sS http://127.0.0.1:3333/health` → `status: ok`, `endpoint: /mcp`, `transport: streamable-http`.
>    - handshake `initialize` ke `/mcp` memakai bearer token klien (contoh ada di README §9) → dapat header `mcp-session-id`.
>    - `node scripts/mcp-compat-probe.mjs --url http://127.0.0.1:3333/mcp --token <token klien>` → tidak ada FAIL.
> 7. Daftarkan klien (path mutlak hasil `pwd`, ganti `/absolute/path/to/...`):
>    ```sh
>    opencode mcp add acode-http --url http://127.0.0.1:3333/mcp --header 'Authorization=Bearer {env:MCP_BEARER_TOKEN}'
>    opencode mcp add acode-stdio -- node "$PWD/dist/stdio.js"
>    codex mcp add acode-http --url http://127.0.0.1:3333/mcp --bearer-token-env-var MCP_BEARER_TOKEN
>    codex mcp add acode-stdio -- node "$PWD/dist/stdio.js"
>    ```
>    Jelaskan bahwa `MCP_BEARER_TOKEN` harus di-export di shell tempat CLI dijalankan, berisi token mentah klien yang bersangkutan. Jangan export token itu untuk entri STDIO. Cek dengan `opencode mcp list`.
> 8. Matikan server smoke test dengan `Ctrl+C` / `SIGTERM`, lalu berikan ringkasan akhir: file yang dibuat/diubah, status tiap verifikasi, perintah untuk menjalankan server, dan langkah berikutnya yang masih butuh input saya (mis. target web). Sertakan `git status --short` untuk membuktikan tidak ada file rahasia yang ter-track.
>
> **DEFINISI SELESAI**
> `.env` valid, dua klien aktif di clients file dengan permission di atas, `npm run check` lulus, `/health` kembali 200, handshake `initialize` berhasil, compat probe tanpa FAIL, entri MCP klien terdaftar, dan tidak ada token/password di file yang ter-track git. Jika salah satu tidak tercapai, laporkan sebagai belum selesai.

---

## 2. Ringkasan target ("konfig kita")

| Item | Nilai |
| :--- | :--- |
| Runtime | Node `>=22 <23`, npm `>=10` (target `v22.23.4` / `10.9.1`) |
| Install | `npm ci`, lalu `npm run build` |
| `.env` | `NODE_ENV=development`, `MCP_HOST=127.0.0.1`, `MCP_PORT=3333`, `MCP_ENDPOINT=/mcp`, `MCP_REQUEST_SIZE_LIMIT=1mb`, `MCP_SESSION_TTL_MS=1800000`, `MCP_MAX_SESSIONS=32`, `LOG_LEVEL=info`, `SHUTDOWN_TIMEOUT_MS=5000` |
| Clients file | `MCP_CLIENTS_FILE=./.mcp/clients.json` (mode `0600`, git-ignored) |
| Workspace | `MCP_WORKSPACE_ROOTS=default=.` |
| Klien HTTP | `codex` + `opencode`, workspaces `["default"]`, permission `filesystem.read,filesystem.search,filesystem.write,project.inspect,git.read,web.inspect,web.session,web.register` |
| STDIO | `MCP_STDIO_CLIENT_ID=opencode`, permission default (read/diagnostic saja) |
| Web targets | `MCP_WEB_TARGETS_FILE=./.mcp/web-targets.json` (opsional; hanya situs own/authorized) |
| Seeker/lab links | `MCP_PUBLIC_BASE_URL` (opsional, HTTPS tunnel/domain; tanpa ini link memakai `http://127.0.0.1:<port>`) |
| Geocoding | `MCP_GEOAPIFY_API_KEY` (opsional, server-side saja; tanpa key `seeker_geo` hanya mengembalikan link Maps) |
| Endpoint | `http://127.0.0.1:3333/mcp`, health `http://127.0.0.1:3333/health` |
| Client entries | `acode-http` + `acode-stdio` di OpenCode dan Codex |

> Catatan: konfigurasi di atas adalah **tanpa** `terminal.execute`, `git.write`, `pentest.self`, dan `web.register` untuk klien STDIO. Jangan menambahkannya tanpa permintaan eksplisit.

---

## 3. Checklist eksekusi agen (versi ringkas)

- [ ] `node -v` → 22.x; `npm -v` → 10.x; `npm ci`
- [ ] `cp .env.example .env` + edit sesuai tabel; token tidak ada di git
- [ ] `mkdir -p .mcp/logs`; siapkan `clients.json` via `client-admin.mjs`, `web-targets.json` via contoh
- [ ] `npm run check` lulus
- [ ] `npm start` → `curl /health` 200
- [ ] handshake `initialize` → `mcp-session-id`
- [ ] `node scripts/mcp-compat-probe.mjs --url http://127.0.0.1:3333/mcp --token <client-token>` → tanpa FAIL
- [ ] `opencode mcp add ...` + `codex mcp add ...` (HTTP & STDIO, path absolut)
- [ ] `git status --short` bersih dari file rahasia; ringkasan akhir ke user

---

## 4. Guardrails untuk agent

- Jangan mengubah `MCP_HOST` ke `0.0.0.0` atau mengekspos port.
- Jangan menaruh token mentah di `README`, `docs/`, `package.json`, atau file test.
- Jangan menjalankan `git add -f` pada `.env`, `.mcp/`, `.mcp-tokens.txt`.
- Jangan menganggap placeholder `replace-with-a-strong-random-token-min-32-chars` sebagai token valid.
- Jangan mengklaim client connectivity "terverifikasi" hanya karena file config dibuat — README §10 mencatat bahwa handshake langsung dari CLI tidak dijalankan; yang diuji adalah sisi server (`npm run compat` / Vitest).
- Jangan mendaftarkan target website tanpa izin; tool web bersifat non-destruktif tetapi tetap membutuhkan otorisasi.
