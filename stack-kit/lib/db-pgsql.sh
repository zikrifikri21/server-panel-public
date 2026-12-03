# shellcheck shell=bash
# Mesin database: PostgreSQL (engine=pgsql di apps.list). Lihat lib/db.sh untuk daftar fungsi yang wajib ada.
# Service bernama "postgres"; admin = role postgres (lewat socket lokal di container, tanpa password).
E_LABEL[pgsql]=PostgreSQL
E_HOST[pgsql]=postgres
E_PORT[pgsql]=5432
E_CONN[pgsql]=pgsql
E_SCHEME[pgsql]=postgresql
E_CI3[pgsql]=postgre
E_CI4[pgsql]=Postgre
E_VOL[pgsql]=pg_data
E_ROOTVAR[pgsql]=PG_ROOT_PASSWORD

PG_USER_TABLES="table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'"

pgsql_templates() {
  mkdir -p docker/pgsql/init docker/pgsql/dumps
  cp "$KIT/templates/pgsql-init.sh" docker/pgsql/init/01-databases.sh
  chmod +x docker/pgsql/init/01-databases.sh
}

pgsql_service() {
  local a
  cat <<EOF
  postgres:
    image: $PG_IMAGE
    container_name: $STACK_NAME-postgres
    restart: unless-stopped
    networks: [app]
    logging: *logging
    environment:
      POSTGRES_PASSWORD: \${PG_ROOT_PASSWORD:?isi PG_ROOT_PASSWORD di .env}
EOF
  for a in "${APPS[@]}"; do [ "$(engine "$a")" != pgsql ] || echo "      DB_$(key "$a")_PASSWORD: \${DB_$(key "$a")_PASSWORD:?}"; done
  cat <<EOF
    volumes:
      - pg_data:/var/lib/postgresql/data
      - ./docker/pgsql/init:/docker-entrypoint-initdb.d:ro
      - ./docker/pgsql/dbs.list:/etc/stack/dbs.list:ro
      - ./docker/pgsql/dumps:/dumps:ro
EOF
  if [ -n "$PG_HOST_PORT" ]; then printf '    ports:\n      - "127.0.0.1:%s:5432"\n' "$PG_HOST_PORT"; fi
  # -h 127.0.0.1: server sementara saat init pertama hanya mendengar di socket -> baru "healthy" setelah init selesai
  cat <<'EOF'
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -q -h 127.0.0.1 -U postgres"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 30s

EOF
}

pgsql_sql() {   # $1=database ('' = postgres) $2=query
  docker compose exec -T postgres psql -U postgres -d "${1:-postgres}" -v ON_ERROR_STOP=1 -qAt -F "$(printf '\t')" -c "$2" </dev/null
}
pgsql_tables()    { pgsql_sql "$1" "SELECT count(*) FROM information_schema.tables WHERE $PG_USER_TABLES"; }
pgsql_has_table() { pgsql_sql "$1" "SELECT count(*) FROM information_schema.tables WHERE $PG_USER_TABLES AND table_name='$2'"; }
pgsql_drop()      { pgsql_sql "" "DROP DATABASE IF EXISTS \"$1\" WITH (FORCE)"; }

pgsql_counts() {   # query_to_xml: count(*) tiap tabel dalam satu query
  pgsql_sql "$1" "SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE $PG_USER_TABLES"
}

pgsql_dump() {   # $1=database $2=file tujuan (.sql); tanpa pemilik/hak akses supaya bisa dipulihkan ke user mana pun
  local db="$1" out="$2"
  if [ "${DRY_RUN:-0}" = 1 ]; then echo "   [dry-run] pg_dump $db > $out"; return 0; fi
  if ! docker compose exec -T postgres pg_dump -U postgres --no-owner --no-privileges "$db" > "$out.part" 2> "$out.err" </dev/null; then
    if grep -q "does not exist" "$out.err" 2>/dev/null; then rm -f "$out.part" "$out.err"; return 2; fi
    warn "pg_dump '$db' gagal: $(tail -n 3 "$out.err" 2>/dev/null)"; rm -f "$out.part"; return 1
  fi
  if ! tail -c 300 "$out.part" | grep -q 'database dump complete'; then
    warn "dump '$db' tidak lengkap (tidak ada penanda 'database dump complete')"; rm -f "$out.part"; return 1
  fi
  mv "$out.part" "$out"; rm -f "$out.err"
}

pgsql_dbinfo() {   # angka baris dari statistik (perkiraan)
  local a d
  for d in $(for a in "${APPS[@]}"; do [ "$(engine "$a")" != pgsql ] || dbname "$a"; done | sort -u); do
    printf '%s\t' "$d"; pgsql_sql "$d" "SELECT count(*) || ' tabel', coalesce(sum(n_live_tup), 0) || ' baris (perkiraan)' FROM pg_stat_user_tables" || echo "(tidak bisa dibaca)"
  done
}

pgsql_restore_hint() { echo "zcat <file>.sql.gz | docker compose exec -T postgres psql -U <user-db> -d <db>"; }
