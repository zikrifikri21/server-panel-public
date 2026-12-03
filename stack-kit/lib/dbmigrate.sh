# shellcheck shell=bash
# stack.sh dbmigrate <app> <mesin> [--replace] — pindahkan database satu app ke mesin lain (mysql <-> pgsql).
# Modul stack.sh (di-source dari sana); mesin database ada di lib/db.sh + lib/db-<mesin>.sh.
#
# Urutan — database SUMBER tidak pernah diubah atau dihapus:
#   1. service mesin tujuan dinyalakan, database + user dibuat (harus kosong; --replace = timpa, isi lama di-backup dulu)
#   2. service app dihentikan, supaya tidak ada data baru selama penyalinan
#   3. dump sumber ke backups/<waktu>-<db>-<asal>-ke-<tujuan>/
#   4. data disalin (copy_<asal>_<tujuan>), lalu jumlah baris tiap tabel dibandingkan
#   5. engine=<tujuan> ditulis ke apps.list; app tetap berhenti sampai `stack.sh deploy <app>`
# Gagal di langkah mana pun: apps.list tidak berubah, database tujuan dibuang, app dinyalakan lagi di mesin lama.
# Kembali ke mesin lama setelah berhasil: ubah engine= di apps.list lalu deploy (data lama masih ada di volumenya).
#
# Menambah arah baru: fungsi copy_<asal>_<tujuan> <app> <folder-backup> (dan precopy_<asal>_<tujuan> <app> untuk
# menolak lebih awal, sebelum ada yang dihentikan).

MIG_UNDO=0; MIG_DROP=0; MIG_STOPPED=0; MIG_FROM=""; MIG_TO=""; MIG_DB=""; MIG_GROUP=(); MIG_SVCS=()

engine_gc() {   # mesin yang tidak dipakai app mana pun: container dihentikan + dihapus. Volume data TETAP ada
  local e="$1" a
  for a in "${APPS[@]}"; do [ "$(engine "$a")" != "$e" ] || return 0; done
  info "${E_LABEL[$e]} tidak dipakai app lagi -> container ${E_HOST[$e]} dihentikan (data tetap di volume ${STACK_NAME}_${E_VOL[$e]})"
  dc stop "${E_HOST[$e]}"; dc rm -f "${E_HOST[$e]}"
}

mig_undo() {   # trap EXIT selama migrasi berjalan
  [ "$MIG_UNDO" = 1 ] || return 0
  MIG_UNDO=0; set +e
  local b
  warn "Migrasi database GAGAL — dikembalikan ke ${E_LABEL[$MIG_FROM]} (data sumber tidak diubah, apps.list tidak diubah)"
  if [ "$MIG_DROP" = 1 ]; then
    db "$MIG_TO" drop "$MIG_DB" >/dev/null 2>&1 && info "database tujuan '$MIG_DB' di ${E_LABEL[$MIG_TO]} dibuang (hasil salinan yang tidak lengkap)"
  fi
  for b in "${MIG_GROUP[@]}"; do A_OPT["$b:engine"]="$MIG_FROM"; done
  engine_gc "$MIG_TO"
  DB_KEEP=""; cmd_gen >/dev/null
  if [ "$MIG_STOPPED" = 1 ]; then info "Jalankan lagi: ${MIG_SVCS[*]}"; dc start "${MIG_SVCS[@]}"; fi
}

mig_write_apps_list() {   # $1=mesin: baris app di MIG_GROUP mendapat engine=<mesin>; komentar di akhir baris dipertahankan
  awk -v apps=" ${MIG_GROUP[*]} " -v to="$1" '{
    line = $0; note = ""; i = index(line, "#")
    if (i) { note = substr(line, i); line = substr(line, 1, i - 1) }
    n = split(line, f, " ")
    if (n >= 3 && index(apps, " " f[1] " ")) {
      gsub(/[ \t]+engine=[^ \t]*/, "", line); sub(/[ \t]+$/, "", line)
      $0 = line " engine=" to (note == "" ? "" : " " note)
    }
    print
  }' apps.list > apps.list.tmp
  cp -f apps.list apps.list.bak; mv -f apps.list.tmp apps.list
}

mig_verify() {   # $1=asal $2=tujuan $3=database: jumlah baris tiap tabel harus sama (nama tabel dibandingkan huruf kecil)
  local s t
  s="$(db "$1" counts "$3" | tr 'A-Z' 'a-z' | tr -d '\r' | sort)" || return 1
  t="$(db "$2" counts "$3" | tr 'A-Z' 'a-z' | tr -d '\r' | sort)" || return 1
  if [ "$s" = "$t" ]; then
    info "Verifikasi: $(grep -c . <<<"$s") tabel, $(awk -F'\t' '{ n += $2 } END { print n + 0 }' <<<"$s") baris — sama di ${E_LABEL[$1]} dan ${E_LABEL[$2]}"
  else
    warn "Verifikasi GAGAL (tabel<TAB>baris). '<' = ${E_LABEL[$1]} (sumber), '>' = ${E_LABEL[$2]} (tujuan):"
    diff <(echo "$s") <(echo "$t") | grep '^[<>]' >&2 || true
    return 1
  fi
}

# ------------------------------------------------------------------ mysql -> pgsql
# pgloader: skema + data + index + foreign key + sequence dalam satu langkah. Login MySQL sebagai user app
# (mysql_native_password; root MySQL 8 memakai caching_sha2 yang tidak didukung pgloader). Password di URI (percent-encoded; env MYSQL_PWD memicu bug pgloader
# "value of SEQUENCE is ..., not of type (SIMPLE-ARRAY (UNSIGNED-BYTE 8))"), file .load chmod 600 dan dihapus sesudah jalan.
copy_mysql_pgsql() {   # $1=app $2=folder backup
  # bukan dari MySQL utama (handshake caching_sha2 ditolak pgloader): dari backup yang baru dibuat, lewat MySQL sementara
  pgloader_temp_mysql "$1" "$2" "$2/$(dbname "$1").sql.gz"
}

# pgloader: database MySQL <host>/<db> (user + password sumber) -> database app di service postgres
urlenc() { local s="$1" i c o=""; for ((i=0; i<${#s}; i++)); do c="${s:i:1}"; case "$c" in [A-Za-z0-9._~-]) o+="$c";; *) o+="$(printf '%%%02X' "'$c")";; esac; done; printf '%s' "$o"; }

pgloader_run() {   # $1=app $2=folder (tempat pgloader.load) $3=host MySQL $4=user MySQL $5=password MySQL
  local a="$1" dir="$2" myhost="$3" myuser="$4" mypass="$5" db u pgpass opts=""
  db="$(dbname "$a")"; u="$(dbuser "$a")"; pgpass="$(db_password "$a")"
  # index dipakai lagi oleh migration berikutnya (dropIndex/dropUnique): pertahankan namanya. App tanpa migration bisa
  # punya nama index kembar antar tabel (sah di MySQL, bentrok di PostgreSQL) -> biarkan pgloader menamai ulang
  ! in_list "${A_TYPE[$a]}" "laravel ci4 yii django" || opts=", preserve index names"
  # bigint unsigned bawaan menjadi numeric: foreign key ke id (bigserial = bigint) lalu ditolak PostgreSQL
  ( umask 077; cat > "$dir/pgloader.load" <<EOF
LOAD DATABASE
     FROM mysql://$myuser:$(urlenc "$mypass")@$myhost/$db
     INTO postgresql://$u:$(urlenc "$pgpass")@postgres/$db
WITH create tables, create indexes, foreign keys, reset sequences$opts
CAST type bigint with extra auto_increment to bigserial drop typemod,
     type bigint when unsigned to bigint drop typemod
ALTER SCHEMA '$db' RENAME TO 'public';
EOF
  )
  info "[$a] pgloader ($PGLOADER_IMAGE): tabel, data, index, foreign key -> schema public"
  local rc=0
  run docker run --rm --network "${STACK_NAME}_app"     -v "$ROOT/$dir/pgloader.load:/migrate.load:ro" "$PGLOADER_IMAGE" pgloader /migrate.load || rc=$?
  rm -f "$dir/pgloader.load"
  return $rc
}

# ------------------------------------------------------------------ pgsql -> mysql
# Tidak ada pgloader ke arah ini: skema MySQL dibuat migration framework, lalu HANYA data yang disalin
# (pg_dump --data-only sebagai INSERT, dibaca MySQL dalam mode ANSI_QUOTES).
# ponytail: tipe khusus PostgreSQL tidak diterjemahkan — bytea, array, range gagal/berubah; timestamptz disimpan
# sebagai UTC tanpa zona. Bila itu dipakai, salin tabelnya manual (dump sumber ada di folder backup).
precopy_pgsql_mysql() {
  in_list "${A_TYPE[$1]}" "laravel ci4 yii django" \
    || die "[$1] PostgreSQL -> MySQL butuh migration framework (laravel, ci4, yii, django) untuk membuat skema MySQL; tipe '${A_TYPE[$1]}' tidak punya. Buat skema MySQL sendiri lalu salin datanya manual."
}

copy_pgsql_mysql() {   # $1=app $2=folder backup
  local a="$1" db; db="$(dbname "$a")"
  info "[$a] skema MySQL dari migration ${A_TYPE[$a]}"
  # Laravel: cache config lama menanam koneksi PostgreSQL
  [ "${A_TYPE[$a]}" != laravel ] || run rm -f "$a/bootstrap/cache/config.php"
  app_migrate "$a"
  if [ "${DRY_RUN:-0}" = 1 ]; then echo "   [dry-run] pg_dump --data-only $db | mysql $db"; return 0; fi
  info "[$a] salin data (tabel MySQL dikosongkan dulu, lalu diisi dari PostgreSQL)"
  # shellcheck disable=SC2016
  {
    echo "SET FOREIGN_KEY_CHECKS=0; SET sql_mode='ANSI_QUOTES,NO_BACKSLASH_ESCAPES'; SET NAMES utf8mb4;"
    mysql_sql "" "SELECT CONCAT('TRUNCATE TABLE \`', table_name, '\`;') FROM information_schema.tables WHERE table_schema='$db' AND table_type='BASE TABLE'"
    echo "SET autocommit=0;"
    # --quote-all-identifiers: kolom bernama kata kunci MySQL (key, rank, ...) tidak dikutip pg_dump biasa
    docker compose exec -T -e PGTZ=UTC postgres pg_dump -U postgres --data-only --column-inserts --rows-per-insert=500 \
        --quote-all-identifiers --no-owner "$db" </dev/null \
      | sed -E -e '/^\\(un)?restrict /d' \
               -e '1,/^INSERT INTO /{/^(SET |SELECT pg_catalog\.set_config\()/d}' \
               -e '/^SELECT pg_catalog\.setval\(/d' \
               -e 's/^INSERT INTO "public"\./INSERT INTO /' \
               -e "s/(\(|, )'([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?)\+00'/\1'\2'/g"   # timestamptz: nilai utuh saja, bukan teks di dalam string
    echo "COMMIT;"
  } | docker compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --default-character-set=utf8mb4 "$0"' "$db"
}

# ------------------------------------------------------------------ perintah
cmd_dbmigrate() {
  guard_handwritten; load
  local a="${1:-}" to="${2:-}" replace=0 from db b n n2 dir
  [ "${3:-}" != --replace ] || replace=1
  [ -n "$a" ] && [ -n "$to" ] || die "pakai: stack.sh dbmigrate <app> <${DB_ENGINES// /|}> [--replace]"
  [ -n "${A_TYPE[$a]:-}" ] || die "app '$a' tidak ada di apps.list"
  in_list "$to" "$DB_ENGINES" || die "mesin database '$to' tidak dikenal (${DB_ENGINES// / | })"
  from="$(engine "$a")"; db="$(dbname "$a")"
  [ "$from" != none ] || die "[$a] engine=none (SQLite / tanpa database): tidak ada server database untuk dipindahkan"
  [ "$from" != "$to" ] || die "[$a] sudah memakai ${E_LABEL[$to]}"
  declare -F "copy_${from}_${to}" >/dev/null \
    || die "pemindahan data ${E_LABEL[$from]} -> ${E_LABEL[$to]} belum didukung (tambah fungsi copy_${from}_${to} di lib/dbmigrate.sh)"
  ! declare -F "precopy_${from}_${to}" >/dev/null || "precopy_${from}_${to}" "$a"
  [ -f docker-compose.yml ] || die "stack belum pernah di-deploy — belum ada data untuk dipindah: tulis engine=$to di apps.list lalu deploy"
  [ "${DRY_RUN:-0}" = 1 ] || docker info >/dev/null 2>&1 || die "tidak bisa mengakses docker (user harus anggota grup docker)"

  MIG_FROM="$from"; MIG_TO="$to"; MIG_DB="$db"; MIG_GROUP=(); MIG_SVCS=()
  for b in "${APPS[@]}"; do   # app lain yang berbagi database ini (db= sama) ikut pindah
    if [ "$(dbname "$b")" = "$db" ] && [ "$(engine "$b")" = "$from" ]; then
      MIG_GROUP+=("$b"); mapfile -t -O "${#MIG_SVCS[@]}" MIG_SVCS < <(app_services "$b")
    fi
  done
  [ "${#MIG_GROUP[@]}" = 1 ] || warn "database '$db' dipakai bersama oleh ${MIG_GROUP[*]} — semuanya ikut pindah"

  if [ "${DRY_RUN:-0}" = 1 ]; then n=1
  else n="$(db "$from" tables "$db")" || die "database sumber tidak bisa dibaca — service ${E_HOST[$from]} berjalan? (stack.sh status)"; fi
  info "[$a] database '$db': ${E_LABEL[$from]} -> ${E_LABEL[$to]} ($n tabel)"

  trap mig_undo EXIT; MIG_UNDO=1
  for b in "${MIG_GROUP[@]}"; do A_OPT["$b:engine"]="$to"; done
  DB_KEEP="$from"; cmd_gen   # compose sementara: mesin tujuan + mesin sumber
  info "Start ${E_LABEL[$to]}"; dc up -d --wait --no-recreate "${E_HOST[$to]}"
  info "Sinkron database & user"; db_sync "$to"

  dir="backups/$(date +%Y%m%d-%H%M%S)-$db-$from-ke-$to"
  mkdir -p "$dir"; chmod 700 backups "$dir"
  if [ "${DRY_RUN:-0}" = 1 ]; then n2=0
  else n2="$(db "$to" tables "$db")" || die "database tujuan tidak bisa dibaca"; fi
  if [ "$n2" -gt 0 ]; then
    [ "$replace" = 1 ] || die "database '$db' di ${E_LABEL[$to]} sudah berisi $n2 tabel (pernah dipakai app ini?). Ulangi dengan --replace untuk menimpanya; isi lamanya di-backup dulu."
    info "--replace: isi lama '$db' di ${E_LABEL[$to]} -> $dir/$db.$to-sebelum-ditimpa.sql.gz, lalu dikosongkan"
    db_backup "$to" "$db" "$dir/$db.$to-sebelum-ditimpa.sql" || die "backup database tujuan gagal — tidak ada yang diubah"
    db "$to" drop "$db"; db_sync "$to"
  fi
  MIG_DROP=1   # mulai di sini database tujuan pasti kosong dan milik migrasi ini: aman dibuang bila gagal

  if [ "${#MIG_SVCS[@]}" -gt 0 ]; then
    info "Hentikan ${MIG_SVCS[*]} (berhenti sampai deploy)"; dc stop "${MIG_SVCS[@]}"; MIG_STOPPED=1
  fi
  if [ "$n" -gt 0 ]; then
    info "Backup ${E_LABEL[$from]} '$db' -> $dir/$db.sql.gz"
    db_backup "$from" "$db" "$dir/$db.sql" || die "backup gagal — tidak ada yang diubah"
    "copy_${from}_${to}" "$a" "$dir"
    [ "${DRY_RUN:-0}" = 1 ] || mig_verify "$from" "$to" "$db" || die "jumlah baris di ${E_LABEL[$to]} tidak sama dengan sumber"
  else
    info "database sumber kosong — tidak ada data yang disalin"
  fi

  if [ "${DRY_RUN:-0}" = 1 ]; then
    echo "   [dry-run] apps.list: ${MIG_GROUP[*]} -> engine=$to"
    for b in "${MIG_GROUP[@]}"; do A_OPT["$b:engine"]="$from"; done
  else
    mig_write_apps_list "$to"
    mkdir -p docker/dbmigrated   # dibaca panel (tombol Deploy berubah warna), dihapus oleh deploy app itu
    for b in "${MIG_GROUP[@]}"; do echo "$from $to" > "docker/dbmigrated/$b"; done
  fi
  MIG_UNDO=0; trap - EXIT
  engine_gc "$from"
  DB_KEEP=""; cmd_gen

  for b in "${MIG_GROUP[@]}"; do
    in_list "${A_TYPE[$b]}" "laravel django" \
      || warn "[$b] ${A_TYPE[$b]}: kode app harus mendukung ${E_LABEL[$to]} (driver terpasang, query tidak khusus ${E_LABEL[$from]})"
  done
  echo
  info "Selesai: ${MIG_GROUP[*]} sekarang engine=$to di apps.list. Dump sumber: $ROOT/$dir"
  echo "   Lanjut : $0 deploy ${MIG_GROUP[*]}      # app BERHENTI sampai di-deploy"
  echo "   Batal  : ubah engine=$to jadi engine=$from di apps.list lalu deploy — data ${E_LABEL[$from]} lama masih utuh"
}
