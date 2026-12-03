# stack-kit

Generator + deployer Docker untuk satu **stack** = satu folder user Linux berisi banyak aplikasi.
Dibaca: `apps.list` (aplikasi apa saja) -> dihasilkan: `docker-compose.yml`, nginx per domain,
init database (MySQL / PostgreSQL), `.env` (password acak). Di belakang Traefik yang sudah ada.

## Pasang sekali (per user, tanpa root)
Di server-panel: tombol **Perbarui** (kartu stack.sh) mengunggah `stack.sh`, `README.md`, `lib/` dan `templates/` ke `~/stack-kit/`,
lalu **Perbaiki** membuat `stack.sh` bisa dieksekusi dan menambahkan `~/stack-kit` ke PATH. Manual:
```bash
unzip -o stack-kit.zip -d ~     # zip berisi folder stack-kit/ (stack.sh + lib/ + templates/) -> ~/stack-kit
sed -i 's/\r$//' ~/stack-kit/stack.sh && chmod +x ~/stack-kit/stack.sh
echo 'export PATH="$HOME/stack-kit:$PATH"' >> ~/.bashrc && source ~/.bashrc
```
User harus anggota grup `docker` (sekali, oleh root: `usermod -aG docker <user>`).

## Pakai (per user, contoh BAK)
```bash
cd /var/www/bak
stack.sh init example.com   # deteksi tipe app, buat stack.conf + apps.list
nano apps.list                  # cek tipe + domain, tambah opsi bila perlu
stack.sh deploy                 # generate + build + migrate + jalankan + tes
```
Tanpa PATH: `~/stack-kit/stack.sh deploy`.

## apps.list
```
# nama      tipe      domain[,domain2]            opsi
blog    laravel   blog.example.com    php=8.3 queue=1
toko    ci3       toko.example.com    static=assets,application/x/default/assets
```
Tipe: `laravel` `ci3` `ci4` `yii` (php-fpm di belakang nginx stack) · `django` `fastapi` `flask` `streamlit` ·
`node` `bun` (express, hapi, elysia, fastify, ...: image dibangun dari folder app, langsung di belakang Traefik) · `auto`.
`stack.sh detect` menampilkan tipe + versi yang akan dipakai.

Versi otomatis (override lewat opsi):
| tipe | sumber | opsi |
|---|---|---|
| laravel, ci4, yii | `"php"` di composer.json (minimal 8.1) | `php=` |
| ci3 | `CI_VERSION`: ≤ 3.1.11 → 7.4, 3.1.12 → 8.0, 3.1.13+ → 8.1 | `php=` |
| python | `.python-version`, `runtime.txt`, `requires-python` (minimal 3.12) | `py=` |
| node | `.nvmrc`, `engines.node` (minimal 22) | `node=` |
| bun | 1 | `bun=` |

CI 3.0.x di PHP ≥ 7.1: id sesi PHP 32 karakter ditolak CI (butuh 40) → login tidak pernah tersimpan.
`ci3.ini` memaksa id 40 karakter; php.ini lama di `docker/php-ci3/` dilengkapi otomatis saat `gen`.

Alamat app = domain pertama di apps.list: CI3 `$config['base_url']` (teks lama yang sama di config.php, mis.
`app_url`, ikut diganti), Laravel `APP_URL` di `.env`, CI4 env `app.baseURL`, Python/Node env `APP_URL` + `BASE_URL`.

Python: django → `gunicorn <paket>.wsgi`, fastapi → `uvicorn modul:app`, flask → `gunicorn modul:app`,
streamlit → `streamlit run file.py`; semua port 8000. Entry dideteksi dari `= FastAPI(` / `= Flask(`, isi
`entry=main:app` / `entry=app:create_app()` bila salah. Django: `migrate` saat deploy, `collectstatic` saat build
(tanpa STATIC_ROOT: sajikan dari app, mis. whitenoise), isi `ALLOWED_HOSTS`.
Node/Bun: script `start` (atau `main`), `build` dijalankan saat build image, app harus listen di `0.0.0.0:$PORT`
(default 3000, opsi `port=`). Semua app non-PHP mendapat `DATABASE_URL=mysql://...`.

Yii2 advanced (folder `frontend/` `backend/` `common/`): domain apps.list = frontend, `backend=admin.domain` = backend;
`php init --env=Production` dijalankan bila belum, DB di `common/config/main-local.php` diubah ke `getenv()`.

Worker (service `<app>-worker`, image sama dengan app): Python `celery` di dependensi → `celery -A <modul> worker`
(django: paket proyek; lainnya file berisi `= Celery(`; override `celery=modul`), `rq` → `rq worker`; `beat=1` menambah
`<app>-beat`. Node/Bun: script `worker` di package.json (`worker=<nama script>` untuk nama lain). `worker=0` mematikan.
Service `redis` (redis:7, volume `redis_data`) dibuat otomatis bila ada app memakai celery/rq/redis/bullmq/ioredis atau
Laravel `QUEUE_CONNECTION/CACHE_STORE/SESSION_DRIVER=redis`; env `REDIS_URL`, `REDIS_HOST`, `CELERY_BROKER_URL`.

Django + `STATIC_ROOT` (atau `static_root=staticfiles`): `collectstatic` saat deploy ke `docker/static/<app>`, disajikan
nginx di `STATIC_URL` (router Traefik `Host && PathPrefix(STATIC_URL)` ke nginx); sisanya ke gunicorn.

Semua opsi (default, akibat, contoh) dijelaskan di bagian **apps.list — penjelasan rinci** di bawah.

`reverb=1` (Laravel Reverb / websocket): service `<app>-reverb` (`php artisan reverb:start`) dengan router
Traefik `Host(domain) && PathPrefix(/app/)` ke port 8080. Container app/queue/scheduler mendapat
`REVERB_HOST=<app>-reverb`, `REVERB_PORT=8080`, `REVERB_SCHEME=http` (internal). Saat `deploy`, `.env` app diisi
`REVERB_APP_ID/KEY/SECRET` (bila kosong) dan `VITE_REVERB_HOST=<domain pertama>`, `VITE_REVERB_PORT=443`,
`VITE_REVERB_SCHEME=https` sebelum build frontend. Vite 8 / vite-plus butuh Node 22: tambah `node=22`.

## apps.list — penjelasan rinci
`apps.list` menjawab satu pertanyaan: **aplikasi apa saja yang dijalankan stack ini, dan bagaimana**. Satu baris = satu
aplikasi. `stack.sh gen` / `deploy` membaca file ini lalu menghasilkan `docker-compose.yml`, konfigurasi nginx, dan
database. Di panel: kartu **Aplikasi (apps.list)** → tab *Edit apps.list* (versi sebelumnya disimpan sebagai `apps.list.bak`).

### Bentuk satu baris
```
nama   tipe   domain[,domain2]   opsi1=nilai opsi2=nilai ...   # komentar bebas
```
Kolom dipisah spasi/tab (jumlahnya bebas, boleh dirata-kan dengan spasi). Tiga kolom pertama **wajib** dan urutannya
tetap; sisa baris adalah opsi `key=nilai` yang dipisah spasi (nilai tidak boleh mengandung spasi).

| Bagian | Wajib | Isi | Aturan & akibatnya |
|---|---|---|---|
| `# ...` | tidak | komentar | Baris kosong dan baris berawalan `#` diabaikan; `#` di tengah baris memotong sisanya. Cara termudah menonaktifkan app: beri `#` di depan barisnya (foldernya tidak disentuh). |
| **nama** | ya | nama app | Harus **sama dengan nama folder** di root stack dan hanya huruf kecil, angka, `-` (mis. `toko-baru`; `toko_baru` ditolak). Dipakai sebagai nama service Docker, nama container (`<stack>-<nama>`), hostname di network internal, dan sumber nama database (`-` → `_`). Dicadangkan, tidak boleh dipakai: `mysql`, `postgres`, `nginx`. |
| **tipe** | ya | jenis aplikasi | `laravel` `ci3` `ci4` `yii` (PHP-FPM di belakang nginx stack) · `django` `fastapi` `flask` `streamlit` (Python) · `node` `bun` (JavaScript) · `auto` = deteksi otomatis dari isi folder (`stack.sh detect` menampilkan hasilnya). `ci2` belum didukung. Tipe menentukan image Docker, perintah menjalankan app, langkah deploy (composer / migrate / build), dan cara kredensial database disuntikkan. |
| **domain** | ya | alamat publik | Satu atau beberapa domain dipisah koma **tanpa spasi**: `app.example.com,www.app.example.com`. **Domain pertama = alamat resmi**: dipakai untuk `APP_URL` Laravel, `base_url` CI3, `app.baseURL` CI4, env `APP_URL`/`BASE_URL` Python & Node, dan `VITE_REVERB_HOST`. Domain lain hanya ikut dirutekan Traefik ke app yang sama. Sertifikat HTTPS dibuat Traefik per domain. |
| **opsi** | tidak | `key=nilai` | Menyetel perilaku tambahan; semuanya opsional dan punya default. Opsi yang tidak dikenal diabaikan tanpa error, jadi salah ketik tidak ketahuan: periksa hasilnya dengan `stack.sh gen` lalu lihat `docker-compose.yml`. |

### Semua opsi
**Versi runtime** (default terdeteksi dari project; isi hanya untuk menimpa)

| Opsi | Berlaku | Default | Penjelasan |
|---|---|---|---|
| `php=8.3` | laravel ci3 ci4 yii | dari `"php"` di `composer.json` (minimal 8.1); CI3 dari `CI_VERSION` (≤3.1.11 → 7.4, 3.1.12 → 8.0, 3.1.13+ → 8.1) | Versi image `php:<versi>-fpm`. Ganti versi = image dibangun ulang saat deploy berikutnya. |
| `node=22` | node; build frontend Laravel | node: `.nvmrc` / `engines.node` (minimal 22); build Laravel: 20 | Versi Node untuk menjalankan app node, atau untuk `npm run build` Laravel. Vite 8 / vite-plus butuh `node=22`. |
| `py=3.12` | django fastapi flask streamlit | `.python-version`, `runtime.txt`, `requires-python` (minimal 3.12) | Versi image `python:<versi>-slim`. |
| `bun=1` | bun | `1` | Versi image Bun. |

**Menjalankan aplikasi**

| Opsi | Berlaku | Default | Penjelasan |
|---|---|---|---|
| `port=3000` | node bun | `3000` | Port yang didengarkan app di dalam container; app **harus** listen di `0.0.0.0:$PORT`. Python selalu 8000 (tidak bisa diubah). |
| `entry=main:app` | python | terdeteksi (`= FastAPI(`, `= Flask(`, `*.wsgi`, file streamlit) | Titik masuk bila deteksi salah: `main:app`, `app:create_app()`, atau nama file untuk streamlit. |
| `workers=3` | django flask | `3` | Jumlah worker gunicorn. |
| `worker=nama` | python node bun | otomatis | Python: terdeteksi dari `celery` / `rq` di dependensi. Node/Bun: script `worker` di `package.json`; `worker=namascript` untuk nama lain; `worker=0` mematikan service `<app>-worker`. |
| `beat=1` | python (celery) | `0` | Menambah service `<app>-beat` (jadwal Celery). |
| `celery=modul` | python | terdeteksi | Modul aplikasi Celery bila deteksi salah. |
| `queue=0` atau `1` | laravel | otomatis: `1` bila `.env` memuat `QUEUE_CONNECTION=database/redis/beanstalkd/sqs` | Service `<app>-queue` (`artisan queue:work`). `0` memaksa mati. |
| `schedule=0` atau `1` | laravel | otomatis: `1` bila ada `$schedule->` / `Schedule::` | Service `<app>-scheduler` (`artisan schedule:work`). |
| `reverb=1` | laravel | `0` | Websocket Laravel Reverb: service `<app>-reverb` (port 8080) dengan rute Traefik `/app/`; `.env` diisi `REVERB_*` dan `VITE_REVERB_*` sebelum build frontend. |
| `backend=admin.example.com` | yii advanced | — | Domain untuk `backend/web`. Tanpa ini backend tidak dibuka (ada peringatan saat deploy). |
| `static=assets,path/lain` | ci3 | `assets` | Folder statis yang disajikan langsung oleh nginx (daftar dipisah koma, relatif ke folder app). Folder yang tidak ada dilewati dengan peringatan. |
| `static_root=staticfiles` | django | dari `STATIC_ROOT` di settings | `collectstatic` ke `docker/static/<app>` yang disajikan nginx. |

**Saat deploy**

| Opsi | Default | Penjelasan |
|---|---|---|
| `build=0` | `1` | `0` melewati `npm run build` (Laravel). Berguna bila `public/build` sudah di-commit. |
| `migrate=auto`, `0`, `1` | `auto` | Menjalankan migration framework (Laravel `migrate`, CI4 `spark migrate`, Yii `migrate`, Django `migrate`). `auto` = lewati bila database sudah berisi tabel hasil dump tetapi **tanpa** tabel catatan migration (supaya skema dari dump tidak ditimpa). `1` paksa jalan, `0` tidak pernah. |
| `seed=0` atau `1` | `0` | Laravel: `db:seed --force` setelah migrate, **di setiap deploy** — seeder harus aman diulang. |

**Database** (bagian terpenting bila memindahkan data — baca contoh di bawah)

| Opsi | Default | Penjelasan |
|---|---|---|
| `engine=mysql`, `pgsql`, atau `none` (alias `sqlite`) | `mysql` | **Mesin** database app ini. Satu stack boleh campur: service `mysql` / `postgres` dibuat hanya bila ada app yang memakainya. Menentukan `DB_CONNECTION`, `DB_HOST` (`mysql` / `postgres`), `DB_PORT`, `DATABASE_URL`, driver CI3/CI4, dan `dsn` Yii. **`engine=none`** = SQLite atau tanpa database: tidak ada service, user, password, dump, atau env `DB_*` untuk app itu — `.env` app berlaku apa adanya (mis. `DB_CONNECTION=sqlite`; file di folder app, ikut di-mount). Laravel: `database/database.sqlite` dibuat otomatis bila belum ada, lalu migrate jalan (`migrate=0` untuk melewati). Tidak dicakup `backup` / `dbmigrate`: salin folder app. Bila semua app `none`, service `mysql` tidak dibuat. Ganti mesin **beserta datanya** lewat panel (klik kanan app → *Migrasi database…*) atau `stack.sh dbmigrate`; mengubah `engine=` langsung di file ini hanya menghasilkan database baru yang kosong. |
| `db=nama_db` | nama app, `-` → `_` | **Nama** database dan user database (maks. 32 karakter untuk user). Hanya huruf, angka, `_`, `-` — **bukan path/file** (file SQL ada di `dump=`). Dua app dengan `db=` yang sama berbagi satu database dan satu password. Saat memindahkan app yang sudah berjalan, `db=` harus persis nama database yang sekarang dipakai. |
| `dump=file.sql` | — | File SQL untuk diisikan ke database **yang masih kosong** saat deploy (tidak pernah menimpa database yang sudah berisi). Dicari relatif ke folder app, lalu ke root stack. Tanpa opsi ini, stack.sh mencari `<app>.sql` / `<db>.sql` di root stack, lalu satu-satunya `*.sql` di folder app. Format yang diterima: `mysqldump` untuk `engine=mysql`; `pg_dump` (teks) **atau dump MySQL** untuk `engine=pgsql` — dump MySQL dikenali otomatis dan dikonversi (lihat bawah). Baris `CREATE DATABASE` / `USE` di dump MySQL dibuang agar data masuk ke database app ini. Dump `pg_dump` pada `engine=mysql` tidak bisa diimpor. |

### Contoh lengkap, bagian demi bagian
```
appa     laravel  app.inovasitech.com   php=8.4 db=appa dump=appa.sql engine=pgsql
└nama    └tipe    └domain (resmi)       └opsi: PHP 8.4 · database "appa" · isi dari appa.sql · di PostgreSQL
```
1. `appa` → harus huruf kecil dan sama dengan nama folder `appa/` (`appA` ditolak).
2. `laravel` → image PHP-FPM 8.4, `composer install`, `key:generate`, `migrate`, `config:cache`, build frontend.
3. `app.inovasitech.com` → alamat resmi; `APP_URL` di `.env` ikut diseragamkan, sertifikat HTTPS otomatis.
4. `php=8.4` → menimpa versi dari `composer.json`.
5. `db=appa` → database & user PostgreSQL bernama `appa`, password acak di `.env` (`DB_APPA_PASSWORD`). **Bukan** nama file.
6. `dump=appa.sql` → file di folder `appa/` atau root stack. Dimasukkan hanya bila database `appa` masih kosong.
7. `engine=pgsql` → app memakai PostgreSQL; service `postgres` (volume `pg_data`) dibuat.

Bila `appa.sql` adalah dump **MySQL**, deploy melakukan ini otomatis (tanpa langkah manual):
1. mengenali formatnya (`MySQL dump`, `ENGINE=`, `/*!40101 …*/`, dst) dan menyisihkannya ke `docker/pgsql/dumps/appa.mysql.sql`;
2. membuat database PostgreSQL kosong + user;
3. menyalakan container MySQL **sementara** (tanpa port host), memuat dump ke dalamnya;
4. memindahkan skema + data + index + foreign key + sequence ke PostgreSQL lewat pgloader;
5. membandingkan jumlah baris tiap tabel (beda = gagal) lalu menghapus container sementara.

Gagal di tengah → database PostgreSQL dikosongkan lagi, file dump tetap ada, deploy berikutnya mengulang dari awal. Bila
database PostgreSQL sudah berisi tabel, dump tidak diimpor lagi. Kode aplikasi tetap harus kompatibel dengan PostgreSQL
(query mentah khusus MySQL tidak diterjemahkan).

### Contoh umum
```
# nama     tipe       domain                          opsi
blog       laravel    blog.example.com                php=8.3 queue=1 schedule=1
toko       ci3        toko.example.com,www.toko.id    db=db_toko static=assets,application/x/assets
api        node       api.example.com                 node=22 port=4000 worker=jobs
wiki       django     wiki.example.com                py=3.12 workers=4 static_root=staticfiles
dashboard  streamlit  dash.example.com                entry=app.py
kasir      laravel    kasir.example.com               engine=pgsql migrate=1 seed=1
adm        yii        adm.example.com                 backend=admin.example.com
live       laravel    live.example.com                reverb=1 node=22 build=1
```

### Setelah mengubah apps.list
- Perubahan baru berlaku setelah `stack.sh deploy` (semua app) atau `stack.sh deploy <app>` (hanya app itu; app lain & database tidak di-restart).
- `stack.sh gen` hanya menghasilkan ulang `docker-compose.yml` / nginx tanpa menjalankan apa pun; `DRY_RUN=1 stack.sh deploy` mencetak semua perintah tanpa mengeksekusinya.
- Menghapus baris tidak menghapus folder, container lama, atau database — itu dibersihkan manual.
- Mengganti nama folder app = app baru (folder + baris apps.list + database baru); data lama tidak ikut pindah.

## Perintah
`init` · `detect` · `type <folder>` · `gen` · `deploy [app...]` · `status` · `test` · `run <app> <cmd>` · `logs [svc]` · `down` ·
`backup [app]` · `dbinfo` · `reload` · `adopt [--reset-db]` · `dbmigrate <app> <mysql|pgsql> [--replace]`
Contoh: `stack.sh run blog php artisan tinker`, `stack.sh logs nginx`.
`stack.sh deploy blog` hanya memproses app itu (build, migrate, cache, recreate service app tsb + reload nginx);
app lain dan MySQL tidak di-restart.
`DRY_RUN=1 stack.sh deploy` hanya mencetak perintah docker.
`.env` app (semua tipe): bila belum ada dan project punya template, `deploy` menyalinnya — urutan `.env.production`,
`.env.prod`, `.env.example`, `.env.sample`, `.env.dist`, `.env.template`, `.env.*` lain (CI4: `env`). `.env` yang sudah
ada tidak pernah ditimpa; app tanpa template dianggap tidak memakai `.env` dan deploy lanjut.

### Artisan (Laravel)
`stack.sh run <app> php artisan <perintah>`: container sementara dari image app (user `www-data`, folder app yang sama),
dihapus setelah selesai. Jalankan dari folder stack.

| Perlu | Perintah |
|---|---|
| Habis edit `.env` | `stack.sh run <app> php artisan config:cache` (atau `stack.sh deploy <app>`) |
| Hapus semua cache (config, route, view, event, cache app) | `stack.sh run <app> php artisan optimize:clear` |
| Satu per satu | `config:clear` · `route:clear` · `view:clear` · `cache:clear` · `event:clear` |
| Buat ulang cache produksi | `stack.sh run <app> php artisan optimize` |
| Link `public/storage` | `stack.sh run <app> php artisan storage:link` |
| Migrasi / status | `stack.sh run <app> php artisan migrate --force` · `migrate:status` |
| Daftar route / tinker | `stack.sh run <app> php artisan route:list` · `tinker` |
| Worker queue pakai kode/config baru | `stack.sh run <app> php artisan queue:restart` |

- Perubahan terbaca php-fpm paling lambat ~10 detik (opcache `revalidate_freq = 10`), tanpa restart.
- `deploy` selalu menjalankan `config:cache` + `view:cache`: setelah `config:clear`, deploy berikutnya meng-cache lagi.
  Jadi habis edit `.env` pakai `config:cache`; `config:clear` saja membuat Laravel membaca `.env` tiap request (lebih lambat).
- Worker `<app>-queue` dan `<app>-scheduler` proses yang jalan terus: config/kode lama tetap terpakai sampai
  `queue:restart` (worker keluar lalu dinyalakan ulang otomatis, `restart: unless-stopped`) atau
  `docker compose restart <app>-queue <app>-scheduler`.
- `storage:link` sudah otomatis tiap deploy; gagalnya diam (mis. `public/storage` berupa folder biasa atau link ke path lain).
  Cek: `ls -ld <app>/public/storage` harus `-> /var/www/<app>/storage/app/public`. Bila tidak, hapus `<app>/public/storage`
  lalu `stack.sh run <app> php artisan storage:link`.

## Database: MySQL atau PostgreSQL (`engine=`)
Tiap app memilih mesin database sendiri: `engine=mysql` (default) atau `engine=pgsql` di apps.list. Satu stack boleh
campur; service `mysql` / `postgres` dibuat hanya bila ada app yang memakainya (volume `mysql_data` / `pg_data`).
Env container otomatis menyesuaikan: Laravel `DB_CONNECTION=pgsql` + `DB_HOST=postgres`, CI3 `dbdriver` (env `DB_DRIVER`),
CI4 `DBDriver=Postgre`, Yii `dsn` `pgsql:`, `DATABASE_URL=postgresql://...` untuk Python/Node. Image PHP/Python membawa
driver PostgreSQL; Dockerfile lama (tanpa `pdo_pgsql`) otomatis diganti template baru (yang lama jadi `Dockerfile.bak`)
saat ada app `engine=pgsql`. `stack.conf`: `PG_IMAGE=postgres:17-alpine`, `PG_HOST_PORT=` (opsional, tunnel ke DBeaver).
Dump `docker/pgsql/dumps/<db>.sql` (format `pg_dump` teks) diimpor ke database yang masih kosong, seperti MySQL. Dump berformat
**MySQL** pada app `engine=pgsql` dikenali otomatis dan dikonversi lewat MySQL sementara + pgloader (`lib/dbimport.sh`;
rinciannya di bagian apps.list).

### Pindah mesin: `stack.sh dbmigrate <app> <mysql|pgsql> [--replace]`
Dari panel: klik kanan app di kartu Aplikasi → **Migrasi database…**. Urutannya (database SUMBER tidak pernah diubah/dihapus):
1. mesin tujuan dinyalakan, database + user dibuat (harus kosong; `--replace` menimpa, isi lamanya di-backup dulu)
2. service app dihentikan (tidak ada data baru selama penyalinan)
3. dump sumber → `backups/<waktu>-<db>-<asal>-ke-<tujuan>/`
4. data disalin, lalu jumlah baris tiap tabel dibandingkan (beda = gagal)
5. `engine=<tujuan>` ditulis ke apps.list (`apps.list.bak` menyimpan yang lama)

Gagal di langkah mana pun: apps.list tidak berubah, database tujuan dibuang, app dinyalakan lagi di mesin lama.
Berhasil: app TETAP berhenti sampai `stack.sh deploy <app>`; di panel tombol Deploy-nya biru (penanda
`docker/dbmigrated/<app>`, dihapus oleh deploy). Mesin lama yang tak dipakai app lagi dihentikan, volume datanya tetap ada:
untuk kembali, ubah `engine=` di apps.list lalu deploy.

| Arah | Cara | Catatan |
|---|---|---|
| mysql → pgsql | `pgloader` (container `dimitri/pgloader`, `PGLOADER_IMAGE` di stack.conf): skema, data, index, foreign key, sequence | `bigint unsigned` → `bigint`; ada nama index kembar antar tabel di app tanpa migration → pgloader menamai ulang |
| pgsql → mysql | skema dari migration framework (laravel, ci4, yii, django), lalu HANYA data (`pg_dump --data-only`) | tipe khusus PostgreSQL (bytea, array, range) tidak diterjemahkan; `timestamptz` disimpan UTC |

Kode app harus kompatibel dengan mesin tujuan (query mentah khusus MySQL/PostgreSQL tidak diterjemahkan).

### Struktur kit (menambah mesin / arah baru)
`stack.sh` (perintah, deteksi, compose) memuat modul di `lib/`: `db.sh` (daftar mesin, backup, dbinfo) · `db-<mesin>.sh`
(satu per mesin: service compose, dump, hitung baris) · `dbmigrate.sh` (migrasi; fungsi `copy_<asal>_<tujuan>`) ·
`dbimport.sh` (dump MySQL → PostgreSQL saat deploy).
Mesin baru: `lib/db-<mesin>.sh` + `templates/<mesin>-init.sh` + namanya di `DB_ENGINES` (db.sh, ServerController, db-migrate.tsx).

## Tambah aplikasi / ubah konfigurasi
Tambah folder app, tambah satu baris di `apps.list`, jalankan `stack.sh deploy`.
File hasil generate (`docker-compose.yml`, `docker/nginx/conf.d/app-*.conf`) ditimpa tiap `gen`;
kustomisasi lewat `docker-compose.override.yml`. Dockerfile/php.ini/my.cnf di `docker/` hanya dibuat
bila belum ada (boleh diedit; hapus filenya untuk dibuat ulang dari template).

## Yang dilakukan otomatis
- Satu server database per mesin per stack (MySQL / PostgreSQL); database + user per app dibuat idempotent, password acak di `.env` (chmod 600).
- Kredensial DB disuntik lewat environment container (`DB_*`), jadi `.env` Laravel tidak perlu diubah.
  CodeIgniter 3: `database.php` diubah ke `getenv()` (password hardcode lama dihapus dari file).
- CodeIgniter 3: session file disimpan di `docker/sessions/<app>/` (volume host), jadi login tidak hilang saat container dibuat ulang.
- Dump `*.sql` (`dump=path` di apps.list, atau satu file di folder app) disalin ke `docker/<mesin>/dumps/<db>.sql` dan diimpor
  saat database masih kosong.
- Dump: baris `CREATE DATABASE`/`USE` dibuang saat impor. Laravel: `migrate` otomatis dilewati bila DB berisi tabel tanpa tabel `migrations` (skema dari dump).
- Laravel: composer install, build frontend (node via `docker run`), key:generate, migrate, cache.
- Tanpa port host: akses publik hanya lewat Traefik. `MYSQL_HOST_PORT` (stack.conf) opsional
  untuk SSH tunnel; pakai port berbeda tiap stack.

## Memindahkan setup docker-compose buatan tangan (adopt)
Untuk folder yang sudah berjalan dengan `docker-compose.yml` manual (service MySQL bernama `mysql`):
```bash
cd /var/www/myteam
nano apps.list          # tulis semua app; db= HARUS sama dengan nama database yang berjalan sekarang
stack.sh adopt          # backup -> hentikan stack lama -> arsipkan file lama
stack.sh deploy         # generate + build + jalankan
stack.sh dbinfo         # bandingkan jumlah tabel dengan backup-adopt-*/dbinfo-sebelum.txt
```
`adopt` TIDAK mengubah apa pun bila backup gagal. Hasilnya: `<db>.sql` per database di root stack
(dibaca `deploy`), `backup-adopt-<waktu>/` (semua database `.sql.gz`, compose + `docker/` lama, `.env` lama,
instruksi kembali ke setup lama). Port MySQL host dan subnet network lama diambil otomatis ke `stack.conf`.
Volume MySQL lama dipakai ulang bila namanya sama (`<STACK_NAME>_mysql_data`); `--reset-db` menghapusnya
dan mengisi ulang dari dump. `stack.sh backup` membuat dump berkala ke `backups/<waktu>/`.

## Setelah deploy
Laravel di belakang Traefik perlu trusted proxy = gateway network stack (dicetak di akhir deploy):
`TrustProxies::$proxies` (Laravel 10) atau `trustProxies(at: [...])` (Laravel 11+).
Set juga `APP_URL=https://...` dan `APP_DEBUG=false` di `.env` aplikasi.

## Catatan
- Nama folder app = nama service Docker: huruf kecil, angka, tanda minus.
- `docker compose down -v` menghapus data database; `stack.sh down` aman (tanpa -v).
- Belum didukung: CI2. Media upload Django (MEDIA_ROOT) belum di-volume-kan: simpan di storage luar atau tambah lewat override.
- `NETWORK_SUBNET` (stack.conf) mengunci subnet network, jadi gateway/trusted proxy Laravel tidak berubah
  saat network dibuat ulang. Pastikan tidak bentrok dengan network Docker lain.
- Linux peka huruf besar-kecil (nama file komponen/view harus persis).
