# Bot WhatsApp Pribadi (AI — Mode Sibuk)

Bot WhatsApp pribadi yang **tetap membiarkan kamu memakai WhatsApp di HP seperti biasa**, dan AI **hanya ikut membalas saat kamu lagi sibuk** (bukan full bot yang mengambil alih nomor).

> **Catatan risiko:** Mode utama memakai **Baileys** (tidak resmi / cara kerjanya seperti WhatsApp Web: cukup scan QR, tanpa daftar Meta). Ada risiko pembatasan/banned dari WhatsApp jika dipakai agresif. Gunakan dengan wajar (hindari spam/broadcast, sebaiknya uji di nomor cadangan dulu). Versi webhook resmi Meta tetap disimpan di project ini dan bisa dijalankan kapan saja lewat `node src/server.js`.

---

## Cara Kerja

- **Default DIAM (`BUSY_MODE_DEFAULT=false`)**: bot tidak membalas chat siapa pun sampai mode sibuk dinyalakan pakai `/sibuk` atau waktu sekarang masuk jadwal `ACTIVE_HOURS`.
- **Delay & gabung pesan beruntun (`REPLY_DELAY_SECONDS=30`)**: saat ada chat masuk, bot menunggu dulu (default 30 detik). Jika pengirim mengirim beberapa pesan berturut-turut dalam jeda itu, semuanya digabung menjadi 1 balasan supaya terasa natural.
- **Batal otomatis saat kamu balas duluan**: kalau kamu membalas manual dari HP selama masa tunggu (atau bahkan saat AI sedang memproses jawaban), balasan AI langsung dibatalkan.
- **Auto-pause per chat (`OWNER_PAUSE_MINUTES=60`)**: begitu kamu membalas manual di chat seseorang, AI otomatis diam di chat tersebut selama 60 menit agar tidak nimbrung. Kalau tiba-tiba kamu sibuk lagi, cukup kirim `/sibuk` — semua pause chat otomatis langsung di-reset.
- **Paham foto & respon ringan VN**: foto/gambar yang masuk saat mode sibuk bisa dibaca AI pakai mode hemat token (`detail: low`, maks. 2 foto per balasan, dengan fallback teks otomatis jika model tidak mendukung vision). Voice note ditanggapi singkat tanpa transkrip supaya tidak boros token.
- **Auto-chat telepon tak terjawab (Missed Call)**: saat mode sibuk ON dan ada telepon/video call WA pribadi yang tidak terjawab, bot menunggu sebentar (`MISSED_CALL_DELAY_SECONDS=6`) lalu mengirim chat singkat natural (dengan cooldown 10 menit agar tidak spam, dan batal otomatis jika kamu keburu balas manual).
- **Filter otomatis**: selalu melewati grup (kecuali `REPLY_IN_GROUPS=true`), status/story (`status@broadcast`), channel/newsletter (`@newsletter`), pesan lama saat baru konek (`append` / lebih dari 2 menit), dan ID pesan duplikat.
- **Kompatibel LID v7**: mendukung identifier `@lid` dan `remoteJidAlt` di Baileys v7 serta deteksi chat sendiri (*Message Yourself*).
- **Ingatan percakapan**: maksimal **10 pesan terakhir** per chat disimpan lokal di SQLite (`data/memory.db`) memakai `node:sqlite` bawaan Node.js.
- **Kepribadian bot**: diatur lewat [prompts/personality.js](prompts/personality.js) (gaya bahasa Indonesia santai seperti chat pribadi).

---

## Persiapan

1. **Node.js 22.5+** (wajib agar `node:sqlite` bawaan tersedia).
2. Install dependency (jika belum):
   ```powershell
   npm.cmd install
   ```
   *(Di Windows PowerShell, pakai `npm.cmd` atau langsung `node` kalau `npm.ps1` diblokir execution policy.)*
3. Pastikan file `.env` sudah ada (salin dari `.env.example` jika belum) dan minimal berisi konfigurasi AI:
   - `AI_BASE_URL` — endpoint OpenAI-compatible (contoh: `https://api.openai.com/v1`)
   - `AI_API_KEY` — API key provider AI
   - `AI_MODEL` — nama model yang aktif di provider tersebut

---

## Cara Menjalankan

Buka terminal di folder project ini, lalu jalankan:

```powershell
node src/baileys.js
```

*(Alternatif: `npm.cmd start`.)*

1. Di terminal akan muncul **QR code**.
2. Buka WhatsApp di HP → **Perangkat Tertaut → Tautkan Perangkat** → scan QR tersebut.
3. Setelah muncul tulisan `Terhubung ke WhatsApp sebagai: ...`, bot siap dipakai (status awal **DIAM / Standby** sampai kamu aktifkan mode sibuk atau masuk jam `ACTIVE_HOURS`).

### Cara Stop & Restart Bot
1. Klik di dalam terminal tempat bot berjalan.
2. Tekan **`Ctrl + C`** (tekan sekali lagi jika perlu) sampai kembali muncul prompt PowerShell `PS ...>`.
   *(Saat bot sedang jalan, teks yang diketik di terminal dianggap perintah bot — bukan perintah PowerShell.)*
3. Untuk menyalakan ulang, ketik:
   ```powershell
   node src/baileys.js
   ```
   *(Tidak perlu scan QR ulang karena sesi login sudah tersimpan di `data/baileys-auth/`, dan status `/sibuk` maupun `/delay` tersimpan di `data/bot-state.json`. Restart wajib dilakukan setiap kali mengubah `.env` atau `prompts/personality.js`.)*

---

## Perintah Kontrol

Kirim di **chat sendiri (*Message Yourself*)** di WhatsApp HP (wajib pakai `/`), **atau** ketik langsung di **terminal** tempat bot berjalan (boleh pakai `/` atau tanpa `/`):

| Perintah (WA) | Alias lain (WA) | Perintah (Terminal) | Fungsi |
|---|---|---|---|
| `/sibuk` | `/busy on`, `/on` | `sibuk`, `on` | Menyalakan mode sibuk & otomatis menghapus pause sementara per chat (AI langsung siap membalas lagi) |
| `/aktif` | `/santai`, `/busy off`, `/off` | `aktif`, `santai`, `off` | Mematikan mode sibuk (AI diam & semua antrean dibatalkan) |
| `/delay,25` | `/delay 25`, `/delay=25`, `/delay, 25` | `delay 25`, `delay,25` | Ubah delay balas jadi 25 detik (`0`–`3600`, `0` = tanpa delay; otomatis tersimpan) |
| `/delay` | — | `delay` | Lihat delay balas yang sedang aktif |
| `/status` | — | `status` | Cek status bot, toggle manual, jadwal, delay, jumlah chat di-pause, dan antrean |
| `/resume` | — | `resume` | Membuka semua pause sementara & langsung membalas chat yang nyangkut (termasuk yang tertahan saat pause, gagal kirim sementara, atau sedang menunggu delay) |
| `/info` | `/help`, `/menu` | `info`, `help`, `menu` | Menampilkan daftar semua perintah & fitur aktif |

> Catatan: di chat sendiri (*Message Yourself*), kata tanpa `/` seperti `sibuk` atau `aktif` sengaja diabaikan supaya catatan pribadimu tidak memicu perintah bot secara tidak sengaja.

---

## Pengaturan `.env`

| Variabel | Default | Keterangan |
|---|---|---|
| `AI_BASE_URL` | `https://api.openai.com/v1` | Base URL API AI (OpenAI-compatible `/chat/completions`) |
| `AI_API_KEY` | *(wajib)* | API key AI |
| `AI_MODEL` | *(wajib)* | Nama model AI |
| `AI_VISION_MODEL` | *(kosong = pakai `AI_MODEL`)* | Opsional: model khusus untuk membaca foto jika `AI_MODEL` tidak mendukung vision |
| `BUSY_MODE_DEFAULT` | `false` | `false` = bot diam saat start; `true` = langsung mode sibuk |
| `REPLY_DELAY_SECONDS` | `30` | Jeda tunggu (detik) sebelum AI membalas; `0` = langsung balas |
| `OWNER_PAUSE_MINUTES` | `60` | Lama bot diam (menit) di suatu chat setelah kamu balas manual |
| `ACTIVE_HOURS` | *(kosong)* | Jadwal otomatis mode sibuk format 24 jam `HH:MM-HH:MM` (contoh: `22:00-07:00`, mendukung lintas tengah malam) |
| `REPLY_IN_GROUPS` | `false` | `false` = skip semua grup; `true` = ikut membalas di grup |
| `ENABLE_MEDIA_VISION` | `true` | `true` = AI bisa melihat isi foto (hemat token); `false` = balas sebagai teks saja |
| `MISSED_CALL_REPLY` | `true` | `true` = otomatis kirim chat saat ada telepon/video call WA tidak terjawab di mode sibuk |
| `MISSED_CALL_DELAY_SECONDS` | `6` | Jeda tunggu (detik) setelah telepon tak terjawab sebelum kirim chat |
| `MISSED_CALL_COOLDOWN_MINUTES` | `10` | Jeda minimal (menit) per nomor agar tidak spam saat menelepon berulang |
| `ALLOWED_NUMBERS` | *(kosong)* | Jika diisi (pisah koma), bot **hanya** membalas nomor di daftar ini (cocok untuk testing). Kosongkan agar semua nomor bisa dibalas saat mode sibuk aktif |
| `IGNORE_NUMBERS` | *(kosong)* | Daftar nomor yang **tidak pernah** dibalas AI walau mode sibuk ON (pisah koma, contoh: keluarga/atasan) |

> Format nomor otomatis dinormalisasi (simbol dibuang, awalan `0` diubah ke `62`).

---

## Struktur File

- `src/baileys.js` — entry point utama mode Baileys (scan QR, terima/kirim pesan, perintah terminal & self-chat).
- `src/busy.js` — logika mode sibuk, jadwal `ACTIVE_HOURS`, debounce pesan, auto-pause, filter nomor, persistensi state, dan parser perintah.
- `src/ai.js` — pemanggilan API OpenAI-compatible (`/chat/completions`).
- `src/memory.js` — penyimpanan riwayat chat di SQLite (`data/memory.db`, batas 10 pesan per chat).
- `src/config.js` — pembacaan dan validasi konfigurasi `.env`.
- `prompts/personality.js` — system prompt gaya balasan AI.
- `src/busy.test.js` — unit test logika mode sibuk.
- `src/server.js` & `src/whatsapp.js` — versi webhook resmi Meta Cloud API (arsip / opsional).

---

## Pengujian, Reset & Keamanan

- **Unit test** (logika jadwal, filter nomor, deteksi self-chat/LID, unwrap pesan ephemeral, parser perintah, debounce/cancel/auto-pause/persistensi):
  ```powershell
  node --test src/busy.test.js
  ```
- **Reset ingatan chat**: hapus `data/memory.db` (otomatis dibuat ulang saat bot jalan).
- **Reset status mode sibuk / pause**: hapus `data/bot-state.json`.
- **Logout / ganti nomor WA**: hapus folder `data/baileys-auth/` lalu jalankan `node src/baileys.js` lagi untuk scan QR baru.
- **Keamanan**: jangan commit atau screenshot isi `.env` (berisi API key / token). Folder `data/` dan `.env` sudah masuk `.gitignore`.

---

## Deploy 24 Jam di DirectAdmin / HostData (Node.js Selector)

1. Buat **subdomain** khusus (misal `bot.domainkamu.my.id`) agar tidak menimpa website utama.
2. Siapkan arsip upload **tanpa** `node_modules/` (install di server lewat tombol **Run NPM Install**). Jika ingin pindah sesi **tanpa scan QR ulang**, sertakan `.env`, `data/baileys-auth/`, `data/bot-state.json`, dan `data/memory.db` *(jangan pernah upload file ini ke GitHub)*.
3. **Matikan dulu bot di laptop (`Ctrl + C`)** sebelum menyalakan di server agar tidak ada 2 sesi bentrok.
4. Di **Node.js Selector → Create Application**:
   - **Node.js version:** `22.24.0` atau `24.24.0` (wajib 22.5+).
   - **Application mode:** `Production`.
   - **Application root:** folder project (misal `wa-bot`).
   - **Application URL:** subdomain tadi (`bot.domainkamu.my.id`).
   - **Application startup file:** **`passenger.cjs`**.
5. Upload & ekstrak project ke folder *Application root*, lalu klik **Run NPM Install** dan **Start/Restart App**.
6. Cek `https://bot.domainkamu.my.id/health` — harusnya mengembalikan `{"ok":true,"connected":true,"busy":...}`.
7. Agar shared hosting tidak menidurkan proses Node saat idle, pasang monitor HTTP gratis (misal UptimeRobot) yang memanggil `https://bot.domainkamu.my.id/health` tiap 5 menit.
8. Setelah bot di server normal, hapus `data/baileys-auth/` (dan `.env` jika perlu) dari laptop kantor.

---

## Versi Webhook Meta Cloud API (Opsional)

Mode resmi Meta tetap tersimpan di `src/server.js` dan bisa dijalankan dengan `node src/server.js` (atau `npm.cmd run start:meta`).

Ringkasan perbedaan dengan Baileys:
- **Tanpa Coexistence**: nomor yang didaftarkan di Meta Dashboard (`Tambahkan nomor telepon`) harus dilepas dari aplikasi WhatsApp HP (chat lama/grup di HP hilang). Cocok untuk nomor khusus/bisnis atau full bot.
- **Dengan Coexistence** (tetap pakai aplikasi WA Business di HP bareng Cloud API): wajib melalui alur **Embedded Signup (Tech Provider)** — butuh Verifikasi Bisnis + App Review di Meta, atau memakai BSP/Partner resmi berbayar.

Variabel `.env` khusus mode Meta:
- `PORT` (default `3000`)
- `WHATSAPP_TOKEN` — gunakan **System User permanent token** (expiration `Never`, izin `whatsapp_business_messaging` dan `whatsapp_business_management`), bukan temporary token 24 jam.
- `WHATSAPP_PHONE_NUMBER_ID` — ID nomor dari Meta Developers.
- `WHATSAPP_VERIFY_TOKEN` — string bebas untuk verifikasi webhook (jangan tertukar dengan `WHATSAPP_TOKEN` saat mengisi kolom *Verifikasi token* di Meta).
- `WHATSAPP_API_VERSION` (default `v23.0`).

Catatan troubleshooting mode Meta yang sempat ditemui:
- Expose `localhost:3000` ke HTTPS publik (misalnya `cloudflared tunnel --url http://localhost:3000`). URL `trycloudflare.com` berubah tiap restart.
- Endpoint yang tersedia di `src/server.js`: `GET /health`, `GET /privacy` (halaman Kebijakan Privasi sederhana untuk syarat mengaktifkan Mode Aplikasi ke **Aktif**), `GET /webhook` (verifikasi), dan `POST /webhook` (pesan masuk, sudah ada deduplikasi `message.id`).
- Pastikan field `messages` di **Produk → Webhooks → Whatsapp Business Account** berstatus **Berlangganan**, **Mode Aplikasi** diset ke **Aktif**, dan app terdaftar di `subscribed_apps` milik WABA (`POST /{waba_id}/subscribed_apps`).
- Pada **Nomor Uji** Meta, penerima balasan dibatasi maksimal 5 nomor yang sudah diverifikasi OTP di daftar **Ke / To** (*error `#131030`* jika belum terdaftar).
