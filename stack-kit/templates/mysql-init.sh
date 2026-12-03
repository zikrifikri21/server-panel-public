#!/bin/bash
# Membuat database + user untuk tiap baris di /etc/stack/dbs.list (KEY database user), dan
# mengimpor /dumps/<database>.sql bila database masih kosong.
# Idempotent: dijalankan otomatis pada first run MySQL, dan oleh `stack.sh deploy` lewat:
#   docker compose exec -T mysql bash /docker-entrypoint-initdb.d/01-databases.sh
set -eo pipefail

MYSQL=(mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" --default-character-set=utf8mb4)

while read -r key db user; do
  [ -z "${key:-}" ] && continue
  case "$key" in \#*) continue;; esac
  var="DB_${key}_PASSWORD"; pass="${!var:-}"
  if [ -z "$pass" ]; then echo "!! $var kosong — lewati $db"; continue; fi

  # mysql_native_password: paling kompatibel dengan klien PHP lama (7.4) tanpa TLS
  "${MYSQL[@]}" <<SQL
CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${user}'@'%' IDENTIFIED WITH mysql_native_password BY '${pass}';
ALTER USER '${user}'@'%' IDENTIFIED WITH mysql_native_password BY '${pass}';
GRANT ALL PRIVILEGES ON \`${db}\`.* TO '${user}'@'%';
FLUSH PRIVILEGES;
SQL

  tables=$("${MYSQL[@]}" -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${db}'" 2>/dev/null || echo 0)
  if [ "${tables:-0}" = "0" ] && [ -f "/dumps/${db}.sql" ]; then
    echo ">> import /dumps/${db}.sql -> ${db}"
    # buang baris CREATE DATABASE / USE di dump agar data masuk ke database app ini, bukan database lain
    sed -E '/^(CREATE DATABASE|USE )/d' "/dumps/${db}.sql" | "${MYSQL[@]}" "$db"
  else
    echo ">> ${db}: siap (tabel: ${tables:-0})"
  fi
done < /etc/stack/dbs.list
