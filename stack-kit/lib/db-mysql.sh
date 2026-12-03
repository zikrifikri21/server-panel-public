# shellcheck shell=bash
# Mesin database: MySQL (default). Lihat lib/db.sh untuk daftar fungsi yang wajib ada.
E_LABEL[mysql]=MySQL
E_HOST[mysql]=mysql
E_PORT[mysql]=3306
E_CONN[mysql]=mysql
E_SCHEME[mysql]=mysql
E_CI3[mysql]=mysqli
E_CI4[mysql]=MySQLi
E_VOL[mysql]=mysql_data
E_ROOTVAR[mysql]=MYSQL_ROOT_PASSWORD

MYSQL_DUMP_OPTS='--single-transaction --routines --triggers --events --hex-blob --no-tablespaces --default-character-set=utf8mb4'

mysql_templates() {
  mkdir -p docker/mysql/init docker/mysql/dumps
  [ -f docker/mysql/my.cnf ] || tmpl "$KIT/templates/my.cnf" @BUFFER@ "$MYSQL_BUFFER" > docker/mysql/my.cnf
  cp "$KIT/templates/mysql-init.sh" docker/mysql/init/01-databases.sh
  chmod +x docker/mysql/init/01-databases.sh
}

mysql_service() {
  local a
  cat <<EOF
  mysql:
    image: $MYSQL_IMAGE
    container_name: $STACK_NAME-mysql
    restart: unless-stopped
    networks: [app]
    logging: *logging
    environment:
      MYSQL_ROOT_PASSWORD: \${MYSQL_ROOT_PASSWORD:?isi MYSQL_ROOT_PASSWORD di .env}
EOF
  for a in "${APPS[@]}"; do [ "$(engine "$a")" != mysql ] || echo "      DB_$(key "$a")_PASSWORD: \${DB_$(key "$a")_PASSWORD:?}"; done
  cat <<EOF
    volumes:
      - mysql_data:/var/lib/mysql
      - ./docker/mysql/my.cnf:/etc/mysql/conf.d/custom.cnf:ro
      - ./docker/mysql/init:/docker-entrypoint-initdb.d:ro
      - ./docker/mysql/dbs.list:/etc/stack/dbs.list:ro
      - ./docker/mysql/dumps:/dumps:ro
EOF
  if [ -n "$MYSQL_HOST_PORT" ]; then printf '    ports:\n      - "127.0.0.1:%s:3306"\n' "$MYSQL_HOST_PORT"; fi
  cat <<'EOF'
    healthcheck:
      test: ["CMD-SHELL", "mysqladmin ping -h 127.0.0.1 -uroot -p\"$$MYSQL_ROOT_PASSWORD\" --silent"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 40s

EOF
}

# tempat query berjalan; lib/dbimport.sh mengarahkannya sementara ke container MySQL sementara
MYSQL_EXEC=(docker compose exec -T mysql)

mysql_sql() {   # $1=database ('' = tanpa) $2=query
  # shellcheck disable=SC2016
  "${MYSQL_EXEC[@]}" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B ${1:+"$1"} -e "$0"' "$2" "$1" </dev/null
}
mysql_tables()    { mysql_sql "" "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$1'"; }
mysql_has_table() { mysql_sql "" "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$1' AND table_name='$2'"; }
mysql_drop()      { mysql_sql "" "DROP DATABASE IF EXISTS \`$1\`"; }

mysql_counts() {   # satu query UNION ALL untuk semua tabel (dirakit MySQL sendiri)
  local q
  q="$(mysql_sql "" "SET SESSION group_concat_max_len=4194304; SELECT GROUP_CONCAT(CONCAT('SELECT ''', table_name, ''', COUNT(*) FROM \`', table_schema, '\`.\`', table_name, '\`') SEPARATOR ' UNION ALL ') FROM information_schema.tables WHERE table_schema='$1' AND table_type='BASE TABLE'")"
  [ -z "$q" ] || [ "$q" = NULL ] || mysql_sql "" "$q"
}

mysql_dump() {   # $1=database $2=file tujuan (.sql). Dipakai juga oleh adopt pada setup lama (service harus bernama "mysql")
  local db="$1" out="$2"
  if [ "${DRY_RUN:-0}" = 1 ]; then echo "   [dry-run] mysqldump $db > $out"; return 0; fi
  # shellcheck disable=SC2016
  if ! docker compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot '"$MYSQL_DUMP_OPTS"' "$0"' "$db" > "$out.part" 2> "$out.err" </dev/null; then
    if grep -q "Unknown database" "$out.err" 2>/dev/null; then rm -f "$out.part" "$out.err"; return 2; fi
    warn "mysqldump '$db' gagal: $(tail -n 3 "$out.err" 2>/dev/null)"; rm -f "$out.part"; return 1
  fi
  if ! tail -c 300 "$out.part" | grep -q 'Dump completed'; then
    warn "dump '$db' tidak lengkap (tidak ada penanda 'Dump completed')"; rm -f "$out.part"; return 1
  fi
  mv "$out.part" "$out"; rm -f "$out.err"
}

mysql_dump_all_gz() {   # $1=file tujuan (.sql.gz): semua database (termasuk milik aplikasi yang tidak ada di apps.list)
  local out="$1"
  if [ "${DRY_RUN:-0}" = 1 ]; then echo "   [dry-run] mysqldump --all-databases | gzip > $out"; return 0; fi
  # shellcheck disable=SC2016
  docker compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --all-databases '"$MYSQL_DUMP_OPTS" 2>/dev/null </dev/null | gzip > "$out.part" \
    && gzip -t "$out.part" && mv "$out.part" "$out" || { rm -f "$out.part"; return 1; }
}

mysql_dbinfo() {   # angka baris InnoDB hanya perkiraan
  local a list=""
  for a in "${APPS[@]}"; do [ "$(engine "$a")" != mysql ] || list+="'$(dbname "$a")',"; done
  [ -n "$list" ] || return 0
  # shellcheck disable=SC2016
  docker compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -e "$0"' \
    "SELECT table_schema AS db, COUNT(*) AS tabel, COALESCE(SUM(table_rows),0) AS baris_perkiraan FROM information_schema.tables WHERE table_schema IN (${list%,}) GROUP BY table_schema ORDER BY 1" </dev/null
}

mysql_restore_hint() { echo "zcat <file>.sql.gz | docker compose exec -T mysql sh -c 'MYSQL_PWD=\"\$MYSQL_ROOT_PASSWORD\" mysql -uroot <db>'"; }
