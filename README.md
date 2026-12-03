<p align="center">
    <img src="docs/logo.png" alt="Server Panel" width="420">
</p>

# Server Panel

Panel web lokal untuk mengelola banyak server lewat SSH: deploy aplikasi Docker (`stack.sh`), terminal, editor &
transfer file antar server, backup database, dan pemantauan kesehatan server.

Server dibaca dari `~/.ssh/config` milik Anda. Panel berjalan **di laptop Anda sendiri** dan login ke server memakai key /
password SSH Anda. Di server tidak perlu dipasang apa pun selain `stack.sh` (diunggah dari panel).

Versi Rust, memakai [Laravel for Rust](https://github.com/laravel/rust) (masih beta, `laravel-rust` 0.1) dengan
Inertia + React.

## Kebutuhan

- Rust stable (rustup) dengan compiler C (Windows: Visual Studio Build Tools)
- Node.js 22+ dan npm
- Klien `ssh` OpenSSH (Windows: yang bawaan Windows)
- Untuk terminal interaktif: compiler native agar `node-pty` bisa terpasang
  (Windows: Visual Studio Build Tools · macOS: `xcode-select --install` · Linux: `build-essential`, `python3`)

## Instalasi

```bash
npm install
cp .env.example .env
cargo run -- key:generate
cargo run -- migrate       # membuat storage/app/database.sqlite
npm run build
```

Jalankan:

```bash
cargo run --release -- serve --host 127.0.0.1 --port 8000
```

Saat mengembangkan: `npm run dev` (server dibangun ulang otomatis + Vite). Perintah lain: `cargo run -- list`.

Buka `/register`, buat akun pertama, lalu login.

Database versi PHP tidak dipindahkan: akun, sandi tersimpan, riwayat aktivitas, dan transfer mulai dari kosong. Secret
webhook diturunkan dari `APP_KEY`, jadi pasang ulang di GitHub (atau salin `APP_KEY` lama sebelum membuat data).

## Menambahkan server

Panel menampilkan setiap `Host` di `~/.ssh/config`:

```sshconfig
Host Produksi
  HostName 203.0.113.10
  User deployer
  Port 22
  IdentityFile ~/.ssh/id_ed25519

Host Produksi-Root
  HostName 203.0.113.10
  User root
  IdentityFile ~/.ssh/id_ed25519
```

- **Key dengan passphrase**: panel menanyakannya sekali; atau `ssh-add` ke ssh-agent supaya tidak ditanya.
- **Server dengan password**: tanpa `IdentityFile`, panel meminta password.
- Passphrase / password disimpan terenkripsi dengan `APP_KEY` di database panel (`storage/app/`). Ganti `APP_KEY` = masukkan ulang.
- Host key server disimpan saat koneksi pertama (`~/.ssh/known_hosts`, dipakai bersama klien `ssh` Anda); bila berubah, koneksi ditolak.
- Host dengan `User root` mendapat terminal interaktif dan akses ke seluruh sistem file.

## Memasang stack.sh di server

Folder `stack-kit/` (stack.sh, template Docker/nginx, dokumentasi) ikut di project ini. Di halaman server:

1. Kartu **stack.sh** → **Perbarui**: mengunggah `stack-kit/` ke `~/stack-kit/` di server.
2. **Perbaiki**: membuat `stack.sh` bisa dieksekusi dan menambahkannya ke PATH.
3. User server harus anggota grup `docker` (sekali, oleh root: `usermod -aG docker <user>`).

Cara menulis `apps.list` dan daftar perintah ada di tombol **Dokumentasi** di panel, atau `stack-kit/README.md`.
Ubah `stack.sh` / template di folder `stack-kit/` project ini, lalu **Perbarui** lagi ke server.

## Memakai panel

Halaman **Server** menampilkan daftar app di stack (`apps.list`). Di tiap baris ada tombol **Deploy** dan tombol **⋮**
(atau klik kanan baris) yang membuka menu app:

- **Deploy**: `stack.sh deploy <app>`. Hasilnya tampil di Terminal; tombol berwarna kuning bila sudah ada commit baru
  yang belum di-deploy, biru bila database app baru dipindah engine-nya.
- **Riwayat deploy**: daftar deploy berhasil (commit, waktu, subjek). Tombol **Log** membuka output deploy itu
  (disimpan di server, `.panel/logs/`, 30 hari). Tombol **Rollback** mengembalikan kode ke commit itu lalu men-deploy ulang.
- **Rollback ke sebelumnya**: jalan pintas ke deploy sebelum yang sekarang. Memakai `git reset --hard`, jadi ditolak bila
  ada perubahan yang belum di-commit. Database tidak ikut dikembalikan (pakai backup).
- **Webhook auto-deploy**: menampilkan Payload URL dan secret untuk GitHub (repo, Settings, Webhooks, event push,
  JSON). Setiap push ke branch yang sedang aktif di folder app menjalankan `git pull --ff-only` lalu deploy, di
  background di server. Syarat: panel bisa login ke server tanpa mengetik sandi (ssh-agent atau key tanpa passphrase)
  dan URL panel bisa dijangkau GitHub. Secret diturunkan dari `APP_KEY`, jadi ganti `APP_KEY` = pasang ulang di GitHub.
- **Backup database** dan **Backup terjadwal**: backup sekarang, atau cron harian 02:00 di server yang menyimpan 14 hari
  terakhir (`backups/` di folder stack, log di `.panel/backup.log`). Isi `PANEL_BACKUP_RCLONE` untuk menyalin juga ke S3
  atau penyimpanan lain lewat rclone (rclone harus terpasang dan dikonfigurasi di server).
- **Migrasi database**: pindah database app antar engine (MySQL, PostgreSQL).

Halaman **Dashboard** menunjukkan kesehatan server (CPU, RAM, disk, proses) dan container: status, CPU, RAM, dan garis
CPU 30 sampel terakhir. **Hubungkan MCP** memasang panel ini sebagai MCP server untuk AI agent (pakai binary hasil
`cargo build --release`; binary yang sedang dipakai tidak bisa ditimpa saat build ulang di Windows).

### Notifikasi saat gagal

Menu **Notifikasi** di sidebar (atau Settings, Notifikasi) mengatur ke mana kabar kegagalan deploy, rollback, dan
auto-deploy dikirim. Isinya disimpan di `storage/app/notify.json` dan menimpa nilai di `.env`; semuanya mati bila kosong.

- **WhatsApp**: tombol **Hubungkan WhatsApp** menampilkan kode QR; di HP buka WhatsApp, Perangkat Tertaut, Tautkan
  Perangkat, lalu pindai. Panel memakai perangkat tertaut sendiri (sesi di `storage/app/wa-auth`), jadi tidak mengganggu
  WhatsApp lain. **Putuskan** melupakan sesi itu (hapus juga perangkatnya di daftar Perangkat Tertaut di HP). Isi
  **Nomor tujuan**, lalu **Simpan dan kirim tes**. Cadangan lewat terminal: `npm run wa:login`. Pustaka WhatsApp yang
  dipakai tidak resmi: cukup untuk beberapa pesan ke diri sendiri, jangan untuk kirim massal.
- **Email**: alamat tujuan (memakai pengaturan `MAIL_*` di `.env`).
- **Discord / Slack**: URL incoming webhook. Dikirim langsung dari server saat deploy gagal.
- **Backup terjadwal**: remote rclone (mis. `s3:bucket/backups`) untuk menyalin backup harian ke S3 atau penyimpanan lain.

## Pengaturan opsional (`.env`)

| Variabel | Default | Kegunaan |
|---|---|---|
| `PANEL_SSH_CONFIG` | `~/.ssh/config` | lokasi ssh config |
| `PANEL_SSH_BIN` | Windows: OpenSSH bawaan · lainnya: `ssh` | klien ssh yang dipakai (ssh-agent mengikuti klien itu) |
| `PANEL_STACK_SH` | `stack-kit/stack.sh` | stack.sh yang diunggah ke server |
| `PANEL_NODE` | `node` | path node untuk terminal (mis. `/opt/homebrew/bin/node` di macOS) |
| `PANEL_TERMINAL_PORT` | `7682` | port lokal WebSocket terminal (127.0.0.1) |
| `PANEL_WA_TO` | kosong | nomor WhatsApp tujuan notifikasi gagal (lihat Notifikasi saat gagal) |
| `PANEL_NOTIFY_MAIL` | kosong | email tujuan notifikasi gagal |
| `PANEL_NOTIFY_URL` | kosong | URL incoming webhook Discord / Slack untuk notifikasi gagal |
| `PANEL_BACKUP_RCLONE` | kosong | remote rclone (mis. `s3:bucket/backups`) untuk menyalin backup terjadwal |

Folder stack per server default `/var/www/<user ssh>`; ubah per host dengan `PANEL_STACK_DIRS=HostA=/srv/apps,HostB=/opt/stack`.

## Keamanan

- Siapa pun yang bisa membuka panel bisa menjalankan perintah di semua server Anda. Jalankan **hanya di
  127.0.0.1** / jaringan pribadi, jangan diekspos ke internet. Setelah akun Anda dibuat, matikan pendaftaran
  (hapus rute `register` di `src/routes/web.rs`, lalu build ulang) bila panel bisa diakses orang lain.
- **Webhook auto-deploy butuh URL yang dijangkau GitHub, tapi jangan membuka seluruh panel.** Yang perlu bisa diakses dari
  internet hanya `POST /hooks/...` (dijaga tanda tangan HMAC dan dibatasi 30 permintaan per menit); halaman login dan
  semua fitur lain tidak boleh. Teruskan hanya jalur itu lewat reverse proxy atau tunnel, misalnya di nginx:

```nginx
location /hooks/ { proxy_pass http://127.0.0.1:8000; }
location /        { return 404; }
```

- Webhook ke server bisa berjalan tanpa Anda hadir, jadi hanya server yang login-nya tanpa sandi (ssh-agent atau key
  tanpa passphrase) yang bisa dideploy lewat webhook. Itu berarti siapa pun yang berhasil memalsukan tanda tangan
  (butuh `APP_KEY` panel) bisa memicu deploy: jaga `APP_KEY` seperti kata sandi.
- Jangan commit `.env`, dan isi `storage/` (sudah ada di `.gitignore`).

## Test

```bash
cargo test
npm run types:check
node tests/js/deploy-steps.check.ts
```
