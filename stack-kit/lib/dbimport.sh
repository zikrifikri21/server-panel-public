# shellcheck shell=bash
# dump= berformat MySQL untuk app engine=pgsql (mis. `appA laravel app.example.com db=appa dump=appa.sql engine=pgsql`).
# psql tidak bisa membaca dump MySQL, jadi deploy: (1) mengenali formatnya (dump_is_mysql) dan menyisihkannya ke
# docker/pgsql/dumps/<db>.mysql.sql, (2) setelah database PostgreSQL dibuat, import_mysql_dump memuatnya ke MySQL SEMENTARA
# (container tanpa port host dan tanpa data tersisa), memindahkannya lewat pgloader (lib/dbmigrate.sh), membandingkan
# jumlah baris tiap tabel, lalu menghapus container sementara. Hanya berjalan bila database PostgreSQL app masih kosong.
# Gagal: database PostgreSQL dikosongkan lagi dan file dump tetap ada, jadi deploy berikutnya mencoba dari awal.

dump_is_mysql() {   # $1=file .sql: format mysqldump / MariaDB? (bukan pg_dump)
  local h; h="$(head -c 65536 "$1" | tr -d '\0')"
  [[ "$h" != *"PostgreSQL database dump"* ]] \
    && grep -qE 'MySQL dump|MariaDB dump|/\*!4[0-9]{4}|ENGINE=|AUTO_INCREMENT|^LOCK TABLES' <<<"$h"
}

# MySQL SEMENTARA yang servernya memakai mysql_native_password sejak handshake: pgloader (qmynd) menolak server yang
# menawarkan caching_sha2 (bawaan MySQL 8) walau user-nya native (QMYND:MYSQL-UNSUPPORTED-AUTHENTICATION), jadi
# MySQL utama stack tidak bisa dipakai langsung. $5 = file .sql / .sql.gz yang dimuat, lalu dipindah ke PostgreSQL.
# Dipanggil lewat `step` (set -e tidak berlaku di dalamnya): setiap langkah memeriksa hasilnya sendiri.
_pgloader_temp_mysql() {   # $1=app $2=nama container sementara $3=password $4=folder catatan $5=file dump
  local a="$1" name="$2" pass="$3" dir="$4" src="$5" db i ready=0
  db="$(dbname "$a")"
  MYSQL_ROOT_PASSWORD="$pass" docker run -d --rm --name "$name" --network "${STACK_NAME}_app" -e MYSQL_ROOT_PASSWORD -e MYSQL_DATABASE="$db"     "$MYSQL_IMAGE" --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci --default-authentication-plugin=mysql_native_password >/dev/null || return 1
  # server sementara saat init hanya mendengar di socket: ping lewat TCP baru berhasil setelah server sungguhan siap
  for i in $(seq 60); do
    # shellcheck disable=SC2016
    if docker exec "$name" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqladmin ping -h 127.0.0.1 -uroot --silent' >/dev/null 2>&1; then ready=1; break; fi
    sleep 2
  done
  [ "$ready" = 1 ] || { warn "[$a] MySQL sementara tidak siap dalam 120 detik"; return 1; }
  info "[$a] muat $src ke MySQL sementara ($(du -h "$src" | cut -f1))"
  # CREATE DATABASE / USE dibuang: data masuk ke database app ini (sama seperti impor MySQL biasa)
  # shellcheck disable=SC2016
  zcat -f "$src" | sed -E '/^(CREATE DATABASE|USE )/d'     | docker exec -i "$name" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --default-character-set=utf8mb4 "$0"' "$db" || return 1
  MYSQL_EXEC=(docker exec -i "$name")
  mysql_sql "" "CREATE USER 'mig'@'%' IDENTIFIED WITH mysql_native_password BY '$pass'; GRANT ALL PRIVILEGES ON \`$db\`.* TO 'mig'@'%'" || return 1
  pgloader_run "$a" "$dir" "$name" mig "$pass" || return 1
  mig_verify mysql pgsql "$db"
}

pgloader_temp_mysql() {   # $1=app $2=folder catatan $3=file dump -> database PostgreSQL app; container sementara selalu dihapus
  local a="$1" dir="$2" src="$3" name pass rc=0
  name="$STACK_NAME-mysql-import"; pass="$(rand)"
  docker rm -f "$name" >/dev/null 2>&1 || true
  _pgloader_temp_mysql "$a" "$name" "$pass" "$dir" "$src" || rc=1
  MYSQL_EXEC=(docker compose exec -T mysql)
  docker rm -f "$name" >/dev/null 2>&1 || true
  return $rc
}

import_mysql_dump() {   # $1=app $2=nama container sementara $3=password $4=folder catatan
  local a="$1" name="$2" pass="$3" dir="$4" db src i ready=0
  db="$(dbname "$a")"; src="docker/pgsql/dumps/$db.mysql.sql"
  MYSQL_ROOT_PASSWORD="$pass" docker run -d --rm --name "$name" --network "${STACK_NAME}_app" -e MYSQL_ROOT_PASSWORD -e MYSQL_DATABASE="$db" \
    "$MYSQL_IMAGE" --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci >/dev/null || return 1
  # server sementara saat init hanya mendengar di socket: ping lewat TCP baru berhasil setelah server sungguhan siap
  for i in $(seq 60); do
    # shellcheck disable=SC2016
    if docker exec "$name" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqladmin ping -h 127.0.0.1 -uroot --silent' >/dev/null 2>&1; then ready=1; break; fi
    sleep 2
  done
  [ "$ready" = 1 ] || { warn "[$a] MySQL sementara tidak siap dalam 120 detik"; return 1; }
  info "[$a] muat $src ke MySQL sementara ($(du -h "$src" | cut -f1))"
  # CREATE DATABASE / USE dibuang: data masuk ke database app ini (sama seperti impor MySQL biasa)
  # shellcheck disable=SC2016
  sed -E '/^(CREATE DATABASE|USE )/d' "$src" \
    | docker exec -i "$name" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --default-character-set=utf8mb4 "$0"' "$db" || return 1
  MYSQL_EXEC=(docker exec -i "$name")
  # pgloader tidak mendukung caching_sha2 (bawaan MySQL 8): user khusus dengan mysql_native_password
  mysql_sql "" "CREATE USER 'mig'@'%' IDENTIFIED WITH mysql_native_password BY '$pass'; GRANT ALL PRIVILEGES ON \`$db\`.* TO 'mig'@'%'" || return 1
  pgloader_run "$a" "$dir" "$name" mig "$pass" || return 1
  mig_verify mysql pgsql "$db"
}

import_mysql_dump() {   # $1=app
  local a="$1" db src dir rc=0
  db="$(dbname "$a")"; src="docker/pgsql/dumps/$db.mysql.sql"
  [ -f "$src" ] || return 0
  if [ "${DRY_RUN:-0}" = 1 ]; then
    echo "   [dry-run] $src -> MySQL sementara ($MYSQL_IMAGE) -> pgloader -> PostgreSQL '$db' -> container sementara dihapus"; return 0
  fi
  if [ "$(db_num pgsql tables "$db")" != 0 ]; then
    info "[$a] database '$db' di PostgreSQL sudah berisi tabel — $src tidak diimpor lagi"; return 0
  fi
  dir="backups/$(date +%Y%m%d-%H%M%S)-$db-impor-dump-mysql"
  mkdir -p "$dir"; chmod 700 backups "$dir"
  info "[$a] dump berformat MySQL + engine=pgsql: MySQL sementara -> PostgreSQL"
  pgloader_temp_mysql "$a" "$dir" "$src" || rc=1
  if [ "$rc" != 0 ]; then
    warn "[$a] impor dump MySQL GAGAL — database PostgreSQL '$db' dikosongkan lagi; $src tetap ada (deploy berikutnya mencoba lagi)"
    db pgsql drop "$db" >/dev/null 2>&1 || true; db_sync pgsql >/dev/null 2>&1 || true
    return 1
  fi
  info "[$a] dump MySQL sudah menjadi database PostgreSQL '$db' (MySQL sementara dihapus; catatan: $dir)"
}
