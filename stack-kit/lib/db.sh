# shellcheck shell=bash
# Database per app — modul stack.sh (di-source dari sana; memakai opt/dbname/dbkey/dc/run/info/warn/die).
#
# Mesin dipilih per app dengan opsi engine= di apps.list (default mysql). Tiap mesin = satu service di compose, dibuat
# hanya bila ada app yang memakainya, dan satu file lib/db-<mesin>.sh.
#
# Menambah mesin baru:
#   1. lib/db-<mesin>.sh  : isi tabel E_*[<mesin>] + fungsi <mesin>_* (contoh terlengkap: db-pgsql.sh)
#   2. namanya di DB_ENGINES di bawah (dan DB_ENGINES di panel: ServerController.php, db-migrate.tsx)
#   3. templates/<mesin>-init.sh (membuat database + user dari dbs.list)
#   4. bila data harus bisa dipindah: fungsi copy_<asal>_<tujuan> di lib/dbmigrate.sh
DB_ENGINES="mysql pgsql"

# sifat tiap mesin, diisi lib/db-<mesin>.sh
declare -A E_LABEL    # nama untuk pesan
declare -A E_HOST     # nama service compose = hostname di network stack
declare -A E_PORT
declare -A E_CONN     # DB_CONNECTION Laravel = nama driver PDO (dsn Yii)
declare -A E_SCHEME   # skema DATABASE_URL
declare -A E_CI3      # dbdriver CodeIgniter 3
declare -A E_CI4      # DBDriver CodeIgniter 4
declare -A E_VOL      # volume data
declare -A E_ROOTVAR  # nama variabel password admin di .env

DB_KEEP=""   # mesin yang tetap dibuat walau tidak dipakai app (dbmigrate: sumber data selama penyalinan)

# engine=none (alias sqlite): app tanpa server database (SQLite di folder app, atau tanpa database) — tidak ada service,
# user, password, dump, backup, atau env DB_* untuknya; bukan mesin di DB_ENGINES.
engine() { local e; e="$(opt "$1" engine mysql)"; [ "$e" != sqlite ] || e=none; echo "$e"; }
engines_used() { { local a; for a in "${APPS[@]}"; do engine "$a"; done; [ -z "$DB_KEEP" ] || echo "$DB_KEEP"; } | { grep -vx none || true; } | sort -u; }
db() { local e="$1" f="$2"; shift 2; "${e}_$f" "$@"; }   # db <mesin> <fungsi> [arg...]  ->  <mesin>_<fungsi> arg...

# Fungsi yang wajib ada per mesin (db <mesin> ...):
#   templates              file init/konfigurasi ke docker/<mesin>/
#   service                blok service compose (YAML)
#   sql <db> <query>       jalankan query sebagai admin; baris hasil, kolom dipisah tab, tanpa header
#   tables <db>            jumlah tabel
#   has_table <db> <tabel> 1 bila ada
#   counts <db>            "tabel<TAB>jumlah baris" untuk semua tabel (hitungan persis)
#   dump <db> <file.sql>   dump lengkap; return 2 = database tidak ada
#   drop <db>              hapus database
#   dbinfo                 ringkasan database app mesin ini
#   restore_hint           contoh perintah memulihkan dump

db_num() {   # db_num <mesin> <fungsi> [arg...]: angka dari query; 0 bila gagal / dry-run
  [ "${DRY_RUN:-0}" = 1 ] && { echo 0; return; }
  local n; n="$(db "$@" 2>/dev/null | tr -dc '0-9' || true)"; echo "${n:-0}"
}

db_passwords() { grep -E '^DB_[A-Z0-9_]+_PASSWORD=' .env | sed -E "s/^([^=]+)=([\"'])(.*)\2\$/\1=\3/"; }   # KEY=nilai tanpa kutip
db_password()  { db_passwords | sed -n "s/^DB_$(dbkey "$1")_PASSWORD=//p" | head -1; }                     # password DB satu app

# Buat database + user yang belum ada (docker/<mesin>/dbs.list), impor dump bila database masih kosong.
# Password lewat stdin (bukan -e: terlihat di ps); container yang tidak di-recreate masih memegang env lama, jadi
# password app yang baru ditambah kosong di sana ("kosong — lewati") -> user DB tidak dibuat -> login ditolak saat migrate
db_sync() {
  if [ "${DRY_RUN:-0}" = 1 ]; then echo "   [dry-run] buat database + user di ${E_HOST[$1]} (docker/$1/dbs.list)"; return 0; fi
  db_passwords | docker compose exec -T "${E_HOST[$1]}" bash -c 'while IFS= read -r l; do export "$l"; done; exec bash /docker-entrypoint-initdb.d/01-databases.sh'
}

db_backup() {   # $1=mesin $2=database $3=file tujuan (.sql) -> $3.gz
  db "$1" dump "$2" "$3" || return
  [ "${DRY_RUN:-0}" = 1 ] || gzip -f "$3"
}

cmd_dbinfo() {   # jumlah tabel + perkiraan baris per database app (angka baris hanya perkiraan)
  load
  [ "${DRY_RUN:-0}" = 1 ] && { echo "   [dry-run] dbinfo"; return 0; }
  local e; for e in $(engines_used); do db "$e" dbinfo; done
}

cmd_backup() {   # [app]: dump database app (semua app bila kosong) ke backups/<waktu>/<db>.sql.gz
  load
  local dir a e f list=("${APPS[@]}")
  dir="backups/$(date +%Y%m%d-%H%M%S)"
  if [ -n "${1:-}" ]; then in_list "$1" "${APPS[*]}" || die "app '$1' tidak ada di apps.list"; list=("$1"); fi
  mkdir -p "$dir"; chmod 700 backups "$dir"
  for a in "${list[@]}"; do
    e="$(engine "$a")"; f="$dir/$(dbname "$a").sql"
    [ "$e" != none ] || { info "[$a] tanpa server database (engine=none) — backup: salin folder app (file .sqlite ada di sana)"; continue; }
    if db_backup "$e" "$(dbname "$a")" "$f"; then info "[$a] $f.gz (${E_LABEL[$e]})"; else warn "[$a] backup gagal"; return 1; fi
  done
  info "Backup selesai: $ROOT/$dir — pulihkan ke database KOSONG:"
  for e in $(for a in "${list[@]}"; do engine "$a"; done | { grep -vx none || true; } | sort -u); do echo "   ${E_LABEL[$e]}: $(db "$e" restore_hint)"; done
}

for _e in $DB_ENGINES; do
  [ -f "$KIT/lib/db-$_e.sh" ] || die "$KIT/lib/db-$_e.sh tidak ada — perbarui stack-kit (panel: tombol Perbarui)"
  # shellcheck disable=SC1090
  . "$KIT/lib/db-$_e.sh"
done
unset _e
