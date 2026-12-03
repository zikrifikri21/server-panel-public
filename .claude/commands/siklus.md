---
description: Siklus otomatis - Pahami, Rencanakan, Eksekusi, Review/Koreksi, ulangi; lalu pindah ke tujuan berikutnya sampai antrean habis, dan lapor ke WA
argument-hint: <tujuan 1> ; <tujuan 2> ; ...
---

Antrean tujuan (dipisah `;`): $ARGUMENTS

Kerjakan tujuan satu per satu, urut. Selesai satu (siklus di bawah hijau) -> langsung mulai tujuan berikutnya tanpa menunggu, tanpa bertanya, kecuali keputusan itu milik user (tindakan sulit dibalik / keluar server / data user). Di tiap fase tulis satu baris status: `[tujuan i/n · 1/4 PAHAM]`, `[2/4 RENCANA]`, `[3/4 EKSEKUSI]`, `[4/4 REVIEW]`, `[ULANG k]`.

## Siklus untuk satu tujuan
1. **Pahami** - baca kode yang tersentuh dan alurnya ujung ke ujung (route -> controller -> stack-kit/script -> UI), memory proyek, `git status`. Rumuskan hasil akhir + kriteria selesai yang bisa diuji (maks 5). Asumsi dicatat, bukan ditanyakan.
2. **Rencanakan** - langkah terkecil yang memenuhi kriteria (ponytail: pakai ulang yang ada, tanpa abstraksi/dependensi baru), file yang diubah, cara verifikasi tiap langkah.
3. **Eksekusi** - Edit (bukan Python text-mode; file harus tetap LF). Tidak commit/push/deploy/ssh tanpa diminta.
4. **Review / koreksi** - jalankan dan baca hasilnya, bukan menebak:
   - PHP: `php -l <file>`, `php artisan test`
   - TS/React: `npx tsc --noEmit` (3 error di `pages/auth/*` sudah ada, abaikan), `node tests/js/deploy-steps.check.ts`
   - Bash: `bash -n stack-kit/stack.sh stack-kit/lib/*.sh scripts/health.sh`; skrip bash yang dibangun PHP (const di controller) diekstrak lalu `bash -n`
   - `git diff`: baca ulang sebagai reviewer; cari kriteria belum terpenuhi, caller lain yang rusak, input tak divalidasi, string shell tanpa `Ssh::quote`, perubahan di luar lingkup.
   - Gagal / belum terpenuhi -> catat akar masalah, kembali ke fase 2 untuk bagian itu saja, `[ULANG k]`. Maks 5 putaran; macet 2x di masalah yang sama -> tandai tujuan itu GAGAL, lanjut ke berikutnya.

## Setelah antrean habis: lapor ke WA
Kirim SATU pesan ringkas dengan `mcp__wa__send_message` ke nomor user sendiri **nomor di `PANEL_WA_TO` pada .env** (hanya nomor itu, tidak ke siapa pun lain): per tujuan satu baris (selesai / gagal + file utama yang berubah), hasil tes (jumlah lulus), dan hal yang belum bisa diuji. Tanpa secret, token, atau isi .env. Kalau tool WA tidak tersedia atau gagal, jangan ulangi berkali-kali: tulis pesannya di laporan akhir.

## Laporan akhir (di terminal)
Per tujuan: apa yang berubah, hasil tiap cek (jujur), yang sengaja tidak dikerjakan. Belum ada commit kecuali diminta.
