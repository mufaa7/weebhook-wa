# Bot WhatsApp Pribadi (AI)

Bot webhook yang membalas chat WhatsApp pribadi pakai AI, dengan gaya bahasa Indonesia sehari-hari yang santai dan natural.

## Fitur
- Webhook WhatsApp Cloud API (Meta Graph API).
- Balasan AI lewat API OpenAI-compatible (OpenAI, Groq, OpenRouter, DeepSeek, Together, dll — tinggal atur base URL + model).
- Kepribadian bot diatur lewat `prompts/personality.js`.
- Ingatan percakapan per nomor tersimpan di SQLite (`data/memory.db`) menggunakan `node:sqlite` bawaan Node.js — tanpa dependency tambahan. Maksimal 10 pesan terakhir per nomor disimpan.

## Persiapan
1. Node.js 18+ (disarankan Node 22.5+ agar `node:sqlite` tersedia).
2. Akun Meta Developer + aplikasi WhatsApp Business (untuk mendapatkan token, phone number ID, dan mendaftarkan callback URL). Ikuti dokumentasi resmi Meta untuk langkah lengkapnya.

## Setup
1. Install dependency:
   ```
   npm install
   ```
2. Salin konfigurasi:
   ```
   Copy-Item .env.example .env      # Windows (PowerShell)
   cp .env.example .env             # macOS / Linux
   ```
3. Isi `.env`:
   - `WHATSAPP_TOKEN` — access token dari Meta.
   - `WHATSAPP_PHONE_NUMBER_ID` — ID nomor WhatsApp di Meta.
   - `WHATSAPP_VERIFY_TOKEN` — string bebas untuk verifikasi webhook.
   - `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` — provider AI yang dipakai.
   - `ALLOWED_NUMBERS` (opsional) — nomor yang boleh memakai bot, pisahkan koma. Kosongkan agar semua nomor bisa.
4. Jalankan:
   ```
   npm start
   ```

## Daftarkan webhook
1. Jalankan server, lalu expose ke internet (misalnya pakai ngrok).
2. Di pengaturan aplikasi Meta, set Callback URL ke `https://domain-anda/webhook` dan Verify Token = nilai `WHATSAPP_VERIFY_TOKEN`.
3. Subscribe field `messages`.

## Catatan
- `.env` berisi secret, jangan di-commit (sudah masuk `.gitignore`).
- Riwayat percakapan tersimpan di `data/memory.db` (folder `data/` tidak ikut ke git). Hapus file itu untuk reset ingatan.
- Kalau gaya balasan terasa panjang/kaku, sesuaikan `prompts/personality.js`.
