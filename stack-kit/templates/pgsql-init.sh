#!/bin/bash
# Membuat database + role untuk tiap baris di /etc/stack/dbs.list (KEY database user), dan
# mengimpor /dumps/<database>.sql (format pg_dump teks) bila database masih kosong.
# Idempotent: dijalankan otomatis pada first run PostgreSQL, dan oleh `stack.sh deploy` lewat:
#   docker compose exec -T postgres bash /docker-entrypoint-initdb.d/01-databases.sh
set -eo pipefail

# socket lokal di container: tanpa password (pg_hba "local all all trust" bawaan image)
PSQL=(psql -v ON_ERROR_STOP=1 -qAt)

while read -r key db user; do
  [ -z "${key:-}" ] && continue
  case "$key" in \#*) continue;; esac
  var="DB_${key}_PASSWORD"; pass="${!var:-}"
  if [ -z "$pass" ]; then echo "!! $var kosong — lewati $db"; continue; fi

  # :'x' / :"x" = nilai dikutip psql (nama dengan tanda minus, password dengan kutip aman)
  "${PSQL[@]}" -U postgres -d postgres -v u="$user" -v p="$pass" -v d="$db" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN', :'u') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'u') \gexec
ALTER ROLE :"u" LOGIN PASSWORD :'p';
SELECT format('CREATE DATABASE %I OWNER %I ENCODING ''UTF8''', :'d', :'u') WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'d') \gexec
SQL

  tables=$("${PSQL[@]}" -U postgres -d "$db" -c "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')" </dev/null)
  if [ "${tables:-0}" = "0" ] && [ -f "/dumps/${db}.sql" ]; then
    echo ">> import /dumps/${db}.sql -> ${db}"
    # sebagai user app: tabel hasil impor menjadi miliknya
    "${PSQL[@]}" -U "$user" -d "$db" -f "/dumps/${db}.sql" </dev/null >/dev/null
  else
    echo ">> ${db}: siap (tabel: ${tables:-0})"
  fi
done < /etc/stack/dbs.list
