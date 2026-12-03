#!/usr/bin/env bash
# stack-kit — generator + deployer Docker untuk satu "stack" (= satu folder user berisi banyak aplikasi).
#
#   cd /var/www/<user>
#   stack.sh init <domain-dasar>   # deteksi app, buat stack.conf + apps.list (dipasang di ~/stack-kit, ada di PATH)
#   nano apps.list                 # cek tipe & domain
#   stack.sh deploy                # generate + build + migrate + jalankan
#
# Tipe app: laravel ci3 ci4 yii (php-fpm + nginx) | django fastapi flask streamlit | node bun (image sendiri, langsung Traefik)
#   Versi PHP/Python/Node dideteksi dari composer.json, CI_VERSION, .python-version/pyproject, .nvmrc/engines;
#   alamat app (base_url CI3, APP_URL Laravel, app.baseURL CI4, env APP_URL/BASE_URL) = domain pertama di apps.list.
# Perintah: init | detect | type <folder> | gen | deploy [app...] | status | test | reload | run <app> <cmd...> | logs [svc] | down
#           backup [app] | dbinfo | adopt [--reset-db]   (adopt = pindahkan setup docker-compose buatan tangan ke stack.sh)
#           unrelease <app>                              (lepas app dari stack; folder tetap, data sedikit ikut dihapus)
#           dbmigrate <app> <mysql|pgsql> [--replace]    (pindahkan database satu app ke mesin lain, data ikut disalin)
# Modul   : lib/db.sh + lib/db-<mesin>.sh (mesin database, backup, dbinfo) · lib/dbmigrate.sh · lib/dbimport.sh (dump MySQL -> pgsql)
#           — folder lib/ harus ada di sebelah file ini
# Variabel: STACK_DIR=<folder> (default: folder aktif), DRY_RUN=1 (hanya cetak perintah docker)
set -euo pipefail

KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${STACK_DIR:-$PWD}"
cd "$ROOT"

info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m !!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

run() { if [ "${DRY_RUN:-0}" = 1 ]; then echo "   [dry-run] $*"; else "$@"; fi; }
dc()  { run docker compose "$@"; }

rand() { openssl rand -hex 16 2>/dev/null || head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32; }
key()  { echo "$1" | tr 'a-z-' 'A-Z_'; }          # nama app -> KEY (huruf besar, _)
var()  { echo "$1" | tr '-' '_'; }                 # nama app -> nama variabel nginx

# ------------------------------------------------------------------ modul
for _m in db dbmigrate dbimport; do
  [ -f "$KIT/lib/$_m.sh" ] || die "$KIT/lib/$_m.sh tidak ada — stack.sh butuh folder lib/ di sebelahnya (panel: tombol Perbarui)"
  # shellcheck disable=SC1090
  . "$KIT/lib/$_m.sh"
done
unset _m

# ------------------------------------------------------------------ deteksi
PHP_TYPES="laravel ci3 ci4 yii"            # php-fpm di belakang nginx stack
PY_TYPES="django fastapi flask streamlit"   # image dari folder app, langsung di belakang Traefik
JS_TYPES="node bun"                         # idem (express, hapi, elysia, fastify, ...)
TYPES="$PHP_TYPES $PY_TYPES $JS_TYPES"
in_list() { case " $2 " in *" $1 "*) return 0;; esac; return 1; }
newer()   { printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1; }   # versi terbesar dari dua

ci_version() { grep -oE "define\('CI_VERSION', *'[^']+'" "$1/system/core/CodeIgniter.php" 2>/dev/null | grep -oE "[0-9][0-9.]*" | head -1 || true; }
laravel_constraint() { sed -n 's/.*"laravel\/framework"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1/composer.json" 2>/dev/null | head -1 || true; }
pydeps() { cat "$1/requirements.txt" "$1/pyproject.toml" "$1/Pipfile" 2>/dev/null | tr 'A-Z' 'a-z' || true; }
js_framework() {   # hanya info untuk detect
  local f; for f in express @hapi/hapi elysia fastify koa hono @nestjs/core next nuxt; do
    grep -q "\"$f\"" "$1/package.json" 2>/dev/null && { printf ', %s' "$f"; return 0; }
  done; return 0
}

detect_type() {
  local d="$1" v deps
  if [ -f "$d/artisan" ] && grep -q '"laravel/framework"' "$d/composer.json" 2>/dev/null; then echo laravel
  elif [ -f "$d/system/core/CodeIgniter.php" ]; then
    v="$(ci_version "$d")"; case "$v" in 2.*) echo ci2;; *) echo ci3;; esac
  elif [ -f "$d/spark" ] && [ -d "$d/app/Config" ]; then echo ci4
  elif [ -f "$d/yii" ] && [ -f "$d/web/index.php" ]; then echo yii                                  # template basic
  elif [ -f "$d/init" ] && [ -d "$d/frontend" ] && [ -d "$d/backend" ] && [ -d "$d/common" ]; then echo yii   # advanced
  elif [ -f "$d/manage.py" ]; then echo django
  elif [ -f "$d/requirements.txt" ] || [ -f "$d/pyproject.toml" ] || [ -f "$d/Pipfile" ]; then
    deps="$(pydeps "$d")"
    if grep -qw streamlit <<<"$deps"; then echo streamlit
    elif grep -qw fastapi <<<"$deps"; then echo fastapi
    elif grep -qw flask <<<"$deps"; then echo flask
    else echo unknown; fi
  elif [ -f "$d/package.json" ] && [ ! -f "$d/composer.json" ]; then
    if [ -f "$d/bun.lockb" ] || [ -f "$d/bun.lock" ] || [ -f "$d/bunfig.toml" ] || grep -q '"elysia"' "$d/package.json"; then echo bun; else echo node; fi
  else echo unknown; fi
}

composer_php() {   # versi PHP dari "php" di composer.json (laravel/ci4/yii); image bookworm -> minimal 8.1. Override: php=8.3
  local v best
  v="$(sed -n 's/.*"php"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1/composer.json" 2>/dev/null | head -1 || true)"
  best="$(grep -oE '[0-9]+\.[0-9]+' <<<"$v" | sort -t. -k1,1n -k2,2n | tail -1 || true)"
  [ -n "$best" ] || { echo 8.2; return; }
  awk -v b="$best" 'BEGIN{ if (b < 8.1) print "8.1"; else if (b < 8.2) print "8.2"; else print b }'
}

# CI3 sampai 3.1.11 belum siap PHP 8 -> 7.4. CI 3.0.x menolak id sesi 32 karakter (PHP >= 7.1), jadi ci3.ini
# memaksa id 40 karakter; PHP 7.1 sendiri TIDAK menolong (justru versi itu yang mengubahnya). 3.1.12: 8.0, 3.1.13+: 8.1
ci3_php() {
  case "$(ci_version "$1")" in 3.0.*|3.1.[0-9]|3.1.1[01]|"") echo 7.4;; 3.1.12) echo 8.0;; *) echo 8.1;; esac
}

py_version() {   # .python-version / runtime.txt = versi persis; requires-python = batas bawah (minimal 3.12)
  local d="$1" v
  v="$(grep -oE '[0-9]+\.[0-9]+' "$d/.python-version" 2>/dev/null | head -1 || true)"
  [ -n "$v" ] || v="$(sed -n 's/^python-\([0-9]*\.[0-9]*\).*/\1/p' "$d/runtime.txt" 2>/dev/null | head -1 || true)"
  [ -z "$v" ] || { echo "$v"; return; }
  v="$(sed -n 's/^requires-python[[:space:]]*=[[:space:]]*"[^0-9]*\([0-9]*\.[0-9]*\).*/\1/p' "$d/pyproject.toml" 2>/dev/null | head -1 || true)"
  newer "${v:-3.12}" 3.12
}

node_version() {   # .nvmrc = versi persis; engines.node = batas bawah (minimal 22)
  local d="$1" v
  v="$(grep -oE '[0-9]+' "$d/.nvmrc" 2>/dev/null | head -1 || true)"
  [ -z "$v" ] || { echo "$v"; return; }
  v="$(sed -n 's/.*"node"[[:space:]]*:[[:space:]]*"[^0-9"]*\([0-9][0-9]*\).*/\1/p' "$d/package.json" 2>/dev/null | head -1 || true)"
  newer "${v:-22}" 22
}

cmd_detect() {
  local d t
  for d in */; do
    d="${d%/}"; case "$d" in docker|node_modules|vendor|backups) continue;; esac
    t="$(detect_type "$d")"; printf '%-24s %-10s' "$d" "$t"
    case "$t" in
      laravel) printf ' framework %s, php %s' "$(laravel_constraint "$d")" "$(composer_php "$d")";;
      ci4|yii) printf ' php %s' "$(composer_php "$d")";;
      ci3) printf ' CI_VERSION %s, php %s' "$(ci_version "$d")" "$(ci3_php "$d")";;
      ci2) printf ' CI_VERSION %s (belum didukung)' "$(ci_version "$d")";;
      django|fastapi|flask|streamlit) printf ' python %s' "$(py_version "$d")";;
      node) printf ' node %s%s' "$(node_version "$d")" "$(js_framework "$d")";;
      bun) printf ' bun%s' "$(js_framework "$d")";;
    esac
    echo
  done
}


# Jangan pernah menimpa docker-compose.yml buatan tangan (setup lama yang sedang berjalan).
guard_handwritten() {
  if [ -f docker-compose.yml ] && ! grep -q 'DIHASILKAN oleh stack.sh' docker-compose.yml; then
    die "docker-compose.yml di $ROOT BUKAN buatan stack.sh (setup manual yang mungkin sedang berjalan).
       Dihentikan supaya aplikasi yang sudah ada tidak tertimpa (compose, nginx, database, label Traefik).
       Pakai folder stack baru, atau migrasikan dengan sengaja (rename dulu docker-compose.yml)."
  fi
}

# ------------------------------------------------------------------ init
# Menulis stack.conf. Opsional: MYSQL_HOST_PORT dan NETWORK_SUBNET lewat variabel CONF_MYSQL_PORT / CONF_SUBNET.
write_stack_conf() {
  local name; name="$(basename "$ROOT" | tr 'A-Z_' 'a-z-')"
  cat > stack.conf <<EOF
# Konfigurasi stack (dibaca stack.sh)
STACK_NAME=$name
APP_UID=$(id -u)
APP_GID=$(id -g)
TIMEZONE=Asia/Makassar
ENTRYPOINT=websecure
CERT_RESOLVER=letsencrypt
MYSQL_IMAGE=mysql:8.0
MYSQL_BUFFER=128M
# kosongkan = MySQL tidak dibuka ke host. Isi port unik (mis. 3307) bila perlu SSH tunnel ke DBeaver
MYSQL_HOST_PORT=${CONF_MYSQL_PORT:-}
# PostgreSQL: hanya dibuat bila ada app dengan engine=pgsql di apps.list (postgres:18+ memakai path data lain: tetap di 17)
PG_IMAGE=postgres:17-alpine
PG_HOST_PORT=
# kosongkan = subnet dipilih Docker (bisa berubah bila network dibuat ulang -> trusted proxy Laravel ikut berubah).
# Isi mis. 172.22.0.0/16 supaya gateway (172.22.0.1) tetap. Pastikan tidak bentrok dengan network lain.
NETWORK_SUBNET=${CONF_SUBNET:-}
EOF
}

cmd_init() {
  guard_handwritten
  local suffix="${1:-}" d t
  [ -n "$suffix" ] || die "pakai: stack.sh init <domain-dasar>   contoh: stack.sh init example.com"
  [ ! -f stack.conf ] || die "stack.conf sudah ada — hapus dulu bila ingin init ulang"
  write_stack_conf
  {
    echo "# nama      tipe       domain[,domain2]               opsi (key=value)"
    echo "# tipe: ${TYPES// / | } | auto"
    echo "# opsi: php=8.3 node=22 py=3.12 bun=1 port=3000 (node/bun) entry=modul:app (python) workers=3 (gunicorn)"
    echo "#       queue=0|1 schedule=0|1 reverb=0|1 build=0 migrate=auto|0|1 seed=0|1 db=nama_db dump=folder/file.sql static=assets,path/lain (ci3)"
    echo "#       engine=${DB_ENGINES// /|}|none (database; none = SQLite / tanpa server database; default mysql. Pindah mesin + data: stack.sh dbmigrate <app> <mesin>)"
    for d in */; do
      d="${d%/}"; case "$d" in docker|node_modules|vendor|backups) continue;; esac
      t="$(detect_type "$d")"
      if in_list "$t" "$TYPES" && [[ "$d" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then printf '%-12s %-10s %s\n' "$d" "$t" "$d.$suffix"
      else echo "# $d  (terdeteksi: $t — belum didukung otomatis, atau nama folder harus huruf kecil/angka/minus)"; fi
    done
  } > apps.list
  info "stack.conf dan apps.list dibuat. Cek isinya:"; echo; cat apps.list; echo
  info "Lanjut: edit apps.list bila perlu, lalu jalankan: $0 deploy"
}

# ------------------------------------------------------------------ baca konfigurasi
declare -A A_TYPE A_DOMAIN A_OPT
APPS=()
HAS_REDIS=0   # diisi cmd_gen (needs_redis)
opt() { local k="$1:$2"; echo "${A_OPT[$k]:-$3}"; }

LOADED=0
load() {
  [ "$LOADED" = 1 ] && return 0
  LOADED=1
  [ -f stack.conf ] || die "stack.conf tidak ada di $ROOT. Jalankan: $0 init <domain-dasar>"
  # shellcheck disable=SC1091
  . ./stack.conf
  : "${STACK_NAME:?}" "${APP_UID:?}" "${APP_GID:?}"
  TIMEZONE="${TIMEZONE:-Asia/Makassar}"; ENTRYPOINT="${ENTRYPOINT:-websecure}"
  CERT_RESOLVER="${CERT_RESOLVER:-letsencrypt}"; MYSQL_IMAGE="${MYSQL_IMAGE:-mysql:8.0}"
  MYSQL_BUFFER="${MYSQL_BUFFER:-128M}"; MYSQL_HOST_PORT="${MYSQL_HOST_PORT:-}"; NETWORK_SUBNET="${NETWORK_SUBNET:-}"
  PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"; PG_HOST_PORT="${PG_HOST_PORT:-}"
  PGLOADER_IMAGE="${PGLOADER_IMAGE:-dimitri/pgloader:latest}"   # dbmigrate mysql -> pgsql # ghcr.io (3.6.10~devel) gagal login MySQL: "value of SEQUENCE ... UNSIGNED-BYTE 8"; image Docker Hub dipakai
  [ -z "$NETWORK_SUBNET" ] || [[ "$NETWORK_SUBNET" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] || die "NETWORK_SUBNET '$NETWORK_SUBNET' tidak valid (contoh: 172.22.0.0/16)"
  [[ "$STACK_NAME" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "STACK_NAME '$STACK_NAME' tidak valid"
  [ -f apps.list ] || die "apps.list tidak ada. Jalankan: $0 init <domain-dasar>"

  local line name type domain rest kv
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"; [[ -z "${line//[[:space:]]/}" ]] && continue
    read -r name type domain rest <<<"$line"
    [ -n "${domain:-}" ] || die "apps.list: baris '$line' harus berisi: nama tipe domain"
    [[ "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "nama app '$name' harus huruf kecil/angka/tanda minus"
    case "$name" in mysql|postgres|nginx) die "nama app '$name' dicadangkan";; esac
    [ -d "$name" ] || die "folder '$name' tidak ada di $ROOT"
    [ "$type" = auto ] && type="$(detect_type "$name")"
    in_list "$type" "$TYPES" || die "app '$name': tipe '$type' belum didukung (${TYPES// / | })"
    A_TYPE[$name]="$type"; A_DOMAIN[$name]="$domain"
    for kv in ${rest:-}; do A_OPT["$name:${kv%%=*}"]="${kv#*=}"; done
    # db= jadi nama database + user MySQL (dipakai di SQL tanpa escape): tolak path / karakter aneh sebelum apa pun berjalan
    # (tanda minus sah: nama database selalu dipakai dalam `backtick` / 'kutip', mis. db=toko-parfum)
    [ -z "${A_OPT[$name:db]:-}" ] || [[ "${A_OPT[$name:db]}" =~ ^[A-Za-z0-9_-]{1,64}$ ]] \
      || die "app '$name': db=${A_OPT[$name:db]} bukan nama database (hanya huruf, angka, _ dan -). Lokasi file SQL pakai dump=path/file.sql"
    in_list "$(opt "$name" engine mysql)" "$DB_ENGINES none sqlite" || die "app '$name': engine=$(opt "$name" engine "") tidak dikenal (${DB_ENGINES// / | } | none | sqlite)"
    APPS+=("$name")
  done < apps.list
  [ "${#APPS[@]}" -gt 0 ] || die "apps.list kosong"
}

dbname()   { local n; n="$(opt "$1" db "$(echo "$1" | tr '-' '_')")"; echo "$n"; }
dbuser()   { local u; u="$(dbname "$1")"; echo "${u:0:32}"; }
# app yang berbagi db= berbagi satu user database -> wajib satu password: pakai KEY app pertama yang memakai db itu
dbkey()    { local b; for b in "${APPS[@]}"; do [ "$(dbname "$b")" = "$(dbname "$1")" ] && { key "$b"; return; }; done; key "$1"; }
phpver()   { if [ "${A_TYPE[$1]}" = ci3 ]; then opt "$1" php "$(ci3_php "$1")"; else opt "$1" php "$(composer_php "$1")"; fi; }
is_php()   { in_list "${A_TYPE[$1]}" "$PHP_TYPES"; }
is_py()    { in_list "${A_TYPE[$1]}" "$PY_TYPES"; }
yii_adv()  { [ "${A_TYPE[$1]}" = yii ] && [ -d "$1/frontend" ] && [ -d "$1/backend" ]; }
webroot()  { if yii_adv "$1"; then echo frontend/web; elif [ "${A_TYPE[$1]}" = yii ]; then echo web; else echo public; fi; }
web_domains() { local b; b="$(opt "$1" backend "")"; echo "${A_DOMAIN[$1]}${b:+,$b}"; }   # + domain backend Yii2 advanced
url()      { echo "https://${A_DOMAIN[$1]%%,*}"; }   # domain pertama di apps.list = alamat resmi app
own_url()  { local h="${2#*://}"; h="${h%%[/:]*}"; in_list "$h" "${A_DOMAIN[$1]//,/ }"; }   # $2 sudah domain app ini?
port()     { if is_py "$1"; then echo 8000; else opt "$1" port 3000; fi; }

# ---- worker app Python/Node (service <app>-worker / <app>-beat, image sama dengan app)
celery_app() {   # modul aplikasi Celery: override celery=; django = paket proyek; selain itu file berisi "= Celery("
  local a="$1" f; f="$(opt "$a" celery "")"; [ -z "$f" ] || { echo "$f"; return; }
  if [ "${A_TYPE[$a]}" = django ]; then f="$(py_entry "$a")"; echo "${f%%.wsgi:*}"; return; fi
  f="$(cd "$a" && grep -rlE '= *Celery\(' --include='*.py' --exclude-dir=venv --exclude-dir=.venv . 2>/dev/null | head -1 || true)"
  [ -z "$f" ] || { f="${f#./}"; f="${f%.py}"; echo "${f//\//.}"; }
}
worker_cmd() {   # isi array YAML perintah worker; kosong = tidak ada. worker=0 mematikan, worker=<script> (node/bun)
  local a="$1" w; w="$(opt "$a" worker auto)"
  [ "$w" != 0 ] || return 0
  if is_py "$a"; then
    if grep -qw celery <<<"$(pydeps "$a")"; then echo "\"celery\", \"-A\", \"$(celery_app "$a")\", \"worker\", \"--loglevel=info\""
    elif grep -qw rq <<<"$(pydeps "$a")"; then echo '"rq", "worker", "--url", "redis://redis:6379/0"'; fi
  else
    [ "$w" != auto ] || w=worker
    grep -qE "\"$w\"[[:space:]]*:" "$a/package.json" || return 0
    if [ "${A_TYPE[$a]}" = bun ]; then echo "\"bun\", \"run\", \"$w\""; else echo "\"npm\", \"run\", \"$w\""; fi
  fi
}
beat_cmd() {   # celery beat (jadwal) hanya bila diminta: beat=1
  if is_py "$1" && [ "$(opt "$1" beat 0)" = 1 ]; then
    echo "\"celery\", \"-A\", \"$(celery_app "$1")\", \"beat\", \"--loglevel=info\", \"--schedule\", \"/tmp/celerybeat-schedule\""
  fi
}
needs_redis() {   # service redis dibuat bila ada app yang memakainya (celery, rq, bullmq, ioredis, Laravel *=redis)
  local a
  for a in "${APPS[@]}"; do
    if is_php "$a"; then grep -qsE '^(QUEUE_CONNECTION|CACHE_STORE|CACHE_DRIVER|SESSION_DRIVER)=redis' "$a/.env" && return 0
    elif is_py "$a"; then grep -qwE 'redis|celery|rq' <<<"$(pydeps "$a")" && return 0
    else grep -qE '"(redis|ioredis|bull|bullmq)"' "$a/package.json" && return 0; fi
  done
  return 1
}

# ---- Django: file statis (collectstatic ke docker/static/<app>) disajikan nginx
dj_settings() { grep -rhsE "^$2 *=" --include='settings*.py' --include=base.py --include=production.py --include=prod.py "$1" | head -1 || true; }
dj_static_root() { local v; v="$(opt "$1" static_root "")"; [ -n "$v" ] || v="$(dj_settings "$1" STATIC_ROOT | grep -oE "['\"][^'\"]+['\"]" | tail -1 | tr -d "'\"" || true)"; echo "$v"; }
dj_static_dir() { local v; v="$(dj_static_root "$1")"; if [[ "$v" = /* ]]; then echo "$v"; else echo "/app/$v"; fi; }   # path di container
dj_static_url() { local v; v="$(dj_settings "$1" STATIC_URL | grep -oE "['\"][^'\"]+['\"]" | head -1 | tr -d "'\"" || true)"; v="${v:-static/}"; v="${v#/}"; echo "/${v%/}/"; }
dj_nginx() { [ "${A_TYPE[$1]}" = django ] && [ -n "$(dj_static_root "$1")" ]; }
has_queue() {
  local v; v="$(opt "$1" queue auto)"
  [ "${A_TYPE[$1]}" = laravel ] || return 1
  if [ "$v" = auto ]; then grep -qE '^QUEUE_CONNECTION=(database|redis|beanstalkd|sqs)' "$1/.env" 2>/dev/null; else [ "$v" = 1 ]; fi
}
has_schedule() {
  local v; v="$(opt "$1" schedule auto)"
  [ "${A_TYPE[$1]}" = laravel ] || return 1
  if [ "$v" = auto ]; then
    grep -qsE '\$schedule->|Schedule::' "$1/app/Console/Kernel.php" "$1/routes/console.php"
  else [ "$v" = 1 ]; fi
}
has_reverb() {   # Laravel Reverb (websocket) — hanya bila diminta: reverb=1
  [ "${A_TYPE[$1]}" = laravel ] && [ "$(opt "$1" reverb 0)" = 1 ]
}
rule_for() { local d out="" ; IFS=, read -ra ds <<<"$1"; for d in "${ds[@]}"; do out+="${out:+ || }Host(\`$d\`)"; done; echo "$out"; }

# ------------------------------------------------------------------ generate
tmpl() { local f="$1"; shift; local c; c="$(cat "$f")"; while [ $# -gt 1 ]; do c="${c//"$1"/"$2"}"; shift 2; done; printf '%s\n' "$c"; }

emit_php_service() {   # $1=app $2=nama service $3=container suffix $4..=extra (baris yaml sudah berindent)
  local a="$1" svc="$2" cs="$3"; shift 3
  local t="${A_TYPE[$a]}" ctx img e; e="$(engine "$a")"
  local dbenv dbdep=""
  if [ "$e" = none ]; then dbenv="      DB_ENGINE: none"   # tanpa DB_*: .env app (mis. DB_CONNECTION=sqlite) berlaku apa adanya
  else
    dbenv="      DB_CONNECTION: ${E_CONN[$e]}
      DB_HOST: ${E_HOST[$e]}
      DB_PORT: \"${E_PORT[$e]}\"
      DB_DATABASE: $(dbname "$a")
      DB_USERNAME: $(dbuser "$a")
      DB_PASSWORD: \${DB_$(dbkey "$a")_PASSWORD:?DB_$(dbkey "$a")_PASSWORD belum ada di .env}"
    dbdep="    depends_on:
      ${E_HOST[$e]}:
        condition: service_healthy"
  fi
  if [ "$t" != ci3 ]; then ctx=./docker/php; img="$STACK_NAME-php:$(phpver "$a")"; else ctx=./docker/php-ci3; img="$STACK_NAME-phpci:$(phpver "$a")"; fi
  local sess=""
  if [ "$t" = ci3 ]; then sess="      - ./docker/sessions/$a:/var/lib/php/sessions"; fi   # session CI tetap ada saat container dibuat ulang
  # backend mengirim event ke container reverb lewat network internal (env container > .env)
  local reverb=""
  if has_reverb "$a"; then
    reverb="      REVERB_HOST: $a-reverb
      REVERB_PORT: \"8080\"
      REVERB_SCHEME: http"
  fi
  # CI4 membaca env bertitik; env container menang atas .env app (DotEnv tidak menimpa yang sudah ada)
  if [ "$t" = ci4 ] && [ "$e" = none ]; then
    reverb="      CI_ENVIRONMENT: production
      app.baseURL: $(url "$a")/"
  elif [ "$t" = ci4 ]; then
    reverb="      CI_ENVIRONMENT: production
      app.baseURL: $(url "$a")/
      database.default.hostname: ${E_HOST[$e]}
      database.default.port: \"${E_PORT[$e]}\"
      database.default.database: $(dbname "$a")
      database.default.username: $(dbuser "$a")
      database.default.password: \${DB_$(dbkey "$a")_PASSWORD}
      database.default.DBDriver: ${E_CI4[$e]}"
  fi
  # CI3: dbdriver di database.php dibaca dari env ini (patch_ci_db)
  if [ "$t" = ci3 ] && [ "$e" != none ]; then reverb="      DB_DRIVER: ${E_CI3[$e]}"; fi
  local build=""
  if [ "$svc" = "$a" ]; then
    build="    build:
      context: $ctx
      args:
        PHP_VERSION: \"$(phpver "$a")\"
        APP_UID: \${APP_UID}
        APP_GID: \${APP_GID}"
  fi
  cat <<EOF
  $svc:
${build:+$build
}    image: $img
    container_name: $STACK_NAME-$a$cs
    restart: unless-stopped
    networks: [app]
    logging: *logging
    working_dir: /var/www/$a
    environment:
$dbenv
${reverb:+$reverb
}$( [ "$HAS_REDIS" != 1 ] || echo "      REDIS_HOST: redis" )
    volumes:
      - ./$a:/var/www/$a
${sess:+$sess
}${dbdep}
EOF
  [ $# -gt 0 ] && printf '%s\n' "$@"
  echo
}

proxy_env() {   # environment app non-PHP (app + worker)
  local a="$1" db u k e; db="$(dbname "$a")"; u="$(dbuser "$a")"; k="DB_$(dbkey "$a")_PASSWORD"; e="$(engine "$a")"
  cat <<EOF
    environment:
      APP_URL: $(url "$a")
      BASE_URL: $(url "$a")
      HOST: 0.0.0.0
      PORT: "$(port "$a")"
EOF
  if [ "$e" != none ]; then cat <<EOF
      DB_CONNECTION: ${E_CONN[$e]}
      DB_HOST: ${E_HOST[$e]}
      DB_PORT: "${E_PORT[$e]}"
      DB_DATABASE: $db
      DB_USERNAME: $u
      DB_PASSWORD: \${$k:?$k belum ada di .env}
      DATABASE_URL: ${E_SCHEME[$e]}://$u:\${$k}@${E_HOST[$e]}:${E_PORT[$e]}/$db
EOF
  fi
  if [ "$HAS_REDIS" = 1 ]; then
    printf '      REDIS_URL: redis://redis:6379/0\n      REDIS_HOST: redis\n      CELERY_BROKER_URL: redis://redis:6379/0\n'
  fi
}

py_entry() {   # django: <paket>.wsgi:application | fastapi/flask: modul:objek | streamlit: file .py. Override: entry=
  local a="$1" f obj cls=FastAPI
  f="$(opt "$a" entry "")"; [ -z "$f" ] || { echo "$f"; return; }
  case "${A_TYPE[$a]}" in
    django) f="$(cd "$a" && ls -- */wsgi.py 2>/dev/null | head -1 || true)"; [ -z "$f" ] || echo "${f%/wsgi.py}.wsgi:application";;
    streamlit)
      for f in streamlit_app.py app.py main.py Home.py; do [ -f "$a/$f" ] && { echo "$f"; return; }; done
      (cd "$a" && grep -lE '^(import|from) streamlit' -- *.py 2>/dev/null | head -1 || true);;
    *)
      [ "${A_TYPE[$a]}" = flask ] && cls=Flask
      # file terdangkal yang berisi "<nama> = FastAPI(" / "= Flask("
      f="$(cd "$a" && grep -rlE "^[A-Za-z_][A-Za-z0-9_]* *= *$cls\(" --include='*.py' --exclude-dir=venv --exclude-dir=.venv --exclude-dir=node_modules . 2>/dev/null \
        | awk '{ print gsub("/", "/"), $0 }' | sort -n | head -1 | cut -d' ' -f2- || true)"
      [ -n "$f" ] || return 0
      obj="$(grep -m1 -oE "^[A-Za-z_][A-Za-z0-9_]* *= *$cls\(" "$a/$f" | sed 's/ *=.*//')"
      f="${f#./}"; f="${f%.py}"; echo "${f//\//.}:$obj";;
  esac
}

py_cmd() {   # perintah container app Python (selalu port 8000), format isi array YAML
  local a="$1" e; e="$(py_entry "$a")"
  [ -n "$e" ] || { warn "[$a] entry point tidak terdeteksi — isi entry= di apps.list (mis. entry=main:app atau entry=app:create_app())"; e=app:app; }
  case "${A_TYPE[$a]}" in
    fastapi)   echo "\"uvicorn\", \"$e\", \"--host\", \"0.0.0.0\", \"--port\", \"8000\", \"--proxy-headers\", \"--forwarded-allow-ips\", \"*\"";;
    streamlit) echo "\"streamlit\", \"run\", \"$e\", \"--server.port=8000\", \"--server.address=0.0.0.0\", \"--server.headless=true\"";;
    *)         echo "\"gunicorn\", \"$e\", \"--bind\", \"0.0.0.0:8000\", \"--workers\", \"$(opt "$a" workers 3)\", \"--forwarded-allow-ips\", \"*\"";;
  esac
}

js_cmd() {   # script "start" bila ada; selain itu "main" / file umum
  local a="$1" r=node m="" f
  if grep -qE '"start"[[:space:]]*:' "$a/package.json"; then
    if [ "${A_TYPE[$a]}" = bun ]; then echo '"bun", "run", "start"'; else echo '"npm", "start"'; fi; return
  fi
  [ "${A_TYPE[$a]}" = bun ] && r=bun
  m="$(sed -n 's/.*"main"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$a/package.json" | head -1 || true)"
  if [ -z "$m" ]; then
    for f in server.js index.js app.js src/index.ts src/index.js src/server.ts index.ts; do [ -f "$a/$f" ] && { m="$f"; break; }; done
  fi
  [ -n "$m" ] || { warn "[$a] tidak ada script \"start\" / main di package.json — dipakai index.js"; m=index.js; }
  echo "\"$r\", \"$m\""
}

emit_proxy_service() {   # app Python/Node/Bun: image dibangun dari folder app sendiri, langsung di belakang Traefik
  # $2=akhiran service (-worker/-beat) + $3=perintah: memakai image app, tanpa build dan tanpa router Traefik
  local a="$1" sfx="${2:-}" t="${A_TYPE[$1]}" df args cmd extra="" r="$STACK_NAME-$1"
  if [ -n "$sfx" ]; then
    printf '  %s:\n    image: %s\n    container_name: %s\n    restart: unless-stopped\n    networks: [app]\n    logging: *logging\n    command: [%s]\n' \
      "$a$sfx" "$STACK_NAME-$a:latest" "$STACK_NAME-$a$sfx" "$3"
    proxy_env "$a"; printf '    depends_on: [%s]\n\n' "$a"
    return
  fi
  if is_py "$a"; then
    df=python; cmd="$(py_cmd "$a")"
    case "$t" in django|flask) extra=gunicorn;; fastapi) extra='uvicorn[standard]';; esac
    args="        PY: \"$(opt "$a" py "$(py_version "$a")")\"
        EXTRA: \"$extra\""
  else
    df="$t"; cmd="$(js_cmd "$a")"
    if [ "$t" = bun ]; then args="        BUN: \"$(opt "$a" bun 1)\""; else args="        NODE: \"$(opt "$a" node "$(node_version "$a")")\""; fi
  fi
  cat <<EOF
  $a:
    build:
      context: ./$a
      dockerfile: ../docker/$df/Dockerfile
      args:
$args
        APP_UID: \${APP_UID}
        APP_GID: \${APP_GID}
    image: $STACK_NAME-$a:latest
    container_name: $STACK_NAME-$a
    restart: unless-stopped
    networks: [app]
    logging: *logging
    command: [$cmd]
EOF
  proxy_env "$a"
  if [ "$(engine "$a")" != none ]; then cat <<EOF
    depends_on:
      ${E_HOST[$(engine "$a")]}:
        condition: service_healthy
EOF
  fi
  cat <<EOF
    labels:
      - "traefik.enable=true"
      - "traefik.docker.network=${STACK_NAME}_app"
      - "traefik.http.services.$r.loadbalancer.server.port=$(port "$a")"
      - "traefik.http.routers.$r.rule=$(rule_for "${A_DOMAIN[$a]}")"
      - "traefik.http.routers.$r.entrypoints=$ENTRYPOINT"
      - "traefik.http.routers.$r.tls=true"
      - "traefik.http.routers.$r.tls.certresolver=$CERT_RESOLVER"
      - "traefik.http.routers.$r.service=$r"

EOF
}

gen_templates() {
  mkdir -p docker/nginx/conf.d docker/nginx/snippets
  local a t dir e
  for a in "${APPS[@]}"; do
    case "${A_TYPE[$a]}" in
      ci3) t=ci3; dir=docker/php-ci3;;
      laravel|ci4|yii) t=laravel; dir=docker/php;;    # satu image PHP (composer, intl) untuk ketiganya
      *) t="${A_TYPE[$a]}"; is_py "$a" && t=python; dir="docker/$t";;
    esac
    mkdir -p "$dir"
    [ -f "$dir/Dockerfile" ] || cp "$KIT/templates/$t.Dockerfile" "$dir/Dockerfile"
    # Dockerfile dari sebelum dukungan PostgreSQL (tanpa pdo_pgsql/libpq) diganti template baru bila ada app pgsql
    if [ "$(engine "$a")" = pgsql ] && grep -q pgsql "$KIT/templates/$t.Dockerfile" && ! grep -q pgsql "$dir/Dockerfile"; then
      cp "$dir/Dockerfile" "$dir/Dockerfile.bak"; cp "$KIT/templates/$t.Dockerfile" "$dir/Dockerfile"
      info "$dir/Dockerfile diganti template baru (driver PostgreSQL); yang lama: $dir/Dockerfile.bak"
    fi
    if is_php "$a"; then [ -f "$dir/php.ini" ] || tmpl "$KIT/templates/$t.ini" @TIMEZONE@ "$TIMEZONE" > "$dir/php.ini"
    # image dibangun dari folder app: jangan ikut menyalin node_modules/venv/dump SQL ke image
    else [ -f "$a/.dockerignore" ] || printf 'node_modules\n.git\n.venv\nvenv\n__pycache__\n*.sql\n*.sql.gz\n' > "$a/.dockerignore"; fi
  done
  # php.ini lama (sebelum perbaikan sesi CI 3.0.x) dilengkapi; berlaku setelah image dibangun ulang
  if [ -f docker/php-ci3/php.ini ] && ! grep -q sid_length docker/php-ci3/php.ini; then
    printf 'session.sid_length = 40\nsession.sid_bits_per_character = 4\n' >> docker/php-ci3/php.ini
    info "docker/php-ci3/php.ini: id sesi 40 karakter (perbaikan login CI 3.0.x)"
  fi
  cp "$KIT/templates/fastcgi.conf" docker/nginx/snippets/fastcgi.conf
  local sa; for sa in "${APPS[@]}"; do [ "${A_TYPE[$sa]}" = ci3 ] && mkdir -p "docker/sessions/$sa" && chmod 770 "docker/sessions/$sa"; done
  for sa in "${APPS[@]}"; do if dj_nginx "$sa"; then mkdir -p "docker/static/$sa"; fi; done
  for e in $(engines_used); do   # file init + daftar database tiap mesin yang dipakai: docker/<mesin>/
    db "$e" templates
    for a in "${APPS[@]}"; do [ "$(engine "$a")" != "$e" ] || echo "$(dbkey "$a") $(dbname "$a") $(dbuser "$a")"; done | sort -u > "docker/$e/dbs.list"
  done
  printf 'server {\n    listen 80 default_server;\n    server_name _;\n    return 444;\n}\n' > docker/nginx/conf.d/00-default.conf
}

gen_nginx_confs() {
  local a sn st s
  rm -f docker/nginx/conf.d/app-*.conf
  for a in "${APPS[@]}"; do
    sn="${A_DOMAIN[$a]//,/ }"
    if dj_nginx "$a"; then   # hanya STATIC_URL; sisanya dirutekan Traefik langsung ke container django
      printf 'server {\n    listen 80;\n    server_name %s;\n    server_tokens off;\n\n    location ^~ %s {\n        alias /var/www/%s/static/;\n        expires 7d;\n        access_log off;\n    }\n    location / { return 404; }\n}\n' \
        "$sn" "$(dj_static_url "$a")" "$a" > "docker/nginx/conf.d/app-$a.conf"
      continue
    fi
    is_php "$a" || continue
    if [ "${A_TYPE[$a]}" != ci3 ]; then   # front controller <webroot>/index.php: laravel, ci4, yii
      tmpl "$KIT/templates/nginx-laravel.conf.tpl" @NAME@ "$a" @SERVERNAMES@ "$sn" @ROOT@ "$(webroot "$a")" > "docker/nginx/conf.d/app-$a.conf"
      if yii_adv "$a"; then
        if [ -n "$(opt "$a" backend "")" ]; then
          { echo; tmpl "$KIT/templates/nginx-laravel.conf.tpl" @NAME@ "$a" @SERVERNAMES@ "$(opt "$a" backend "" | tr , ' ')" @ROOT@ backend/web; } >> "docker/nginx/conf.d/app-$a.conf"
        else warn "[$a] Yii2 advanced: backend tidak dibuka — isi backend=admin.domain di apps.list"; fi
      fi
    else
      st=""; IFS=, read -ra ss <<<"$(opt "$a" static assets)"
      for s in "${ss[@]}"; do
        st+="    location ^~ /${s#/}/ {"$'\n'"        expires 7d;"$'\n'"        try_files \$uri =404;"$'\n'"    }"$'\n'
      done
      tmpl "$KIT/templates/nginx-ci3.conf.tpl" @NAME@ "$a" @SERVERNAMES@ "$sn" @VAR@ "$(var "$a")" @STATIC@ "$st" > "docker/nginx/conf.d/app-$a.conf"
    fi
  done
}

gen_env() {
  [ -f .env ] || { : > .env; chmod 600 .env; }
  setdef() { grep -qE "^$1=" .env || echo "$1=$2" >> .env; }
  setdef APP_UID "$APP_UID"; setdef APP_GID "$APP_GID"
  local e; for e in $(engines_used); do setdef "${E_ROOTVAR[$e]}" "$(rand)"; done
  local a; for a in "${APPS[@]}"; do [ "$(engine "$a")" = none ] || setdef "DB_$(key "$a")_PASSWORD" "$(rand)"; done
  [ -f .gitignore ] || printf '.env\ndocker/*/dumps/*.sql\n/*.sql\ndocker/sessions/\nbackups/\nbackup-adopt-*/\n*.bak\n' > .gitignore
}

gen_compose() {
  local a s e
  {
    cat <<EOF
# DIHASILKAN oleh stack.sh — jangan edit manual (akan ditimpa saat 'gen'/'deploy').
# Kustomisasi: buat docker-compose.override.yml (otomatis dibaca docker compose).
name: $STACK_NAME

x-logging: &logging
  driver: json-file
  options:
    max-size: "10m"
    max-file: "3"

services:
EOF
    for e in $(engines_used); do db "$e" service; done
    if [ "$HAS_REDIS" = 1 ]; then
      printf '  redis:\n    image: redis:7-alpine\n    container_name: %s-redis\n    restart: unless-stopped\n    networks: [app]\n    logging: *logging\n    command: ["redis-server", "--appendonly", "yes"]\n    volumes:\n      - redis_data:/data\n\n' "$STACK_NAME"
    fi
    local php=() static=() w
    for a in "${APPS[@]}"; do
      if ! is_php "$a"; then
        emit_proxy_service "$a"
        w="$(worker_cmd "$a")"; [ -z "$w" ] || emit_proxy_service "$a" -worker "$w"
        w="$(beat_cmd "$a")";   [ -z "$w" ] || emit_proxy_service "$a" -beat "$w"
        if dj_nginx "$a"; then static+=("$a"); fi
        continue
      fi
      php+=("$a")
      emit_php_service "$a" "$a" ""
      if has_queue "$a"; then
        emit_php_service "$a" "$a-queue" "-queue" "    user: www-data" '    command: ["php", "artisan", "queue:work", "--sleep=3", "--tries=3", "--max-time=3600"]'
      fi
      if has_schedule "$a"; then
        emit_php_service "$a" "$a-scheduler" "-scheduler" "    user: www-data" '    command: ["php", "artisan", "schedule:work"]'
      fi
      if has_reverb "$a"; then
        # browser -> wss://<domain>/app/<key> (Traefik) -> container ini; /apps/... (API publish) tetap internal
        emit_php_service "$a" "$a-reverb" "-reverb" "    user: www-data" \
          '    command: ["php", "artisan", "reverb:start", "--host=0.0.0.0", "--port=8080"]' \
          "    labels:" \
          "      - \"traefik.enable=true\"" \
          "      - \"traefik.docker.network=${STACK_NAME}_app\"" \
          "      - \"traefik.http.services.$STACK_NAME-$a-ws.loadbalancer.server.port=8080\"" \
          "      - \"traefik.http.routers.$STACK_NAME-$a-ws.rule=($(rule_for "${A_DOMAIN[$a]}")) && PathPrefix(\`/app/\`)\"" \
          "      - \"traefik.http.routers.$STACK_NAME-$a-ws.entrypoints=$ENTRYPOINT\"" \
          "      - \"traefik.http.routers.$STACK_NAME-$a-ws.tls=true\"" \
          "      - \"traefik.http.routers.$STACK_NAME-$a-ws.tls.certresolver=$CERT_RESOLVER\"" \
          "      - \"traefik.http.routers.$STACK_NAME-$a-ws.service=$STACK_NAME-$a-ws\""
      fi
    done
    # ---- nginx
    echo "  nginx:"
    echo "    image: nginx:1.27-alpine"
    echo "    container_name: $STACK_NAME-nginx"
    echo "    restart: unless-stopped"
    echo "    networks: [app]"
    echo "    logging: *logging"
    echo "    depends_on: [$(IFS=,; echo "${php[*]}" | sed 's/,/, /g')]"
    echo "    labels:"
    echo "      - \"traefik.enable=true\""
    echo "      - \"traefik.docker.network=${STACK_NAME}_app\""
    echo "      - \"traefik.http.services.$STACK_NAME-web.loadbalancer.server.port=80\""
    local rt rule
    for a in "${php[@]}" "${static[@]}"; do
      if is_php "$a"; then rt="$STACK_NAME-$a"; rule="$(rule_for "$(web_domains "$a")")"
      else rt="$STACK_NAME-$a-static"; rule="($(rule_for "${A_DOMAIN[$a]}")) && PathPrefix(\`$(dj_static_url "$a")\`)"; fi
      echo "      - \"traefik.http.routers.$rt.rule=$rule\""
      echo "      - \"traefik.http.routers.$rt.entrypoints=$ENTRYPOINT\""
      echo "      - \"traefik.http.routers.$rt.tls=true\""
      echo "      - \"traefik.http.routers.$rt.tls.certresolver=$CERT_RESOLVER\""
      echo "      - \"traefik.http.routers.$rt.service=$STACK_NAME-web\""
    done
    echo "    volumes:"
    echo "      - ./docker/nginx/conf.d:/etc/nginx/conf.d:ro"
    echo "      - ./docker/nginx/snippets:/etc/nginx/snippets:ro"
    for a in "${php[@]}"; do
      if [ "${A_TYPE[$a]}" = laravel ]; then
        echo "      - ./$a/public:/var/www/$a/public:ro"
        echo "      - ./$a/storage/app/public:/var/www/$a/storage/app/public:ro"
      elif [ "${A_TYPE[$a]}" != ci3 ]; then
        echo "      - ./$a/$(webroot "$a"):/var/www/$a/$(webroot "$a"):ro"
        if yii_adv "$a"; then echo "      - ./$a/backend/web:/var/www/$a/backend/web:ro"; fi
      else
        echo "      - ./$a/index.php:/var/www/$a/index.php:ro"
        IFS=, read -ra ss <<<"$(opt "$a" static assets)"
        for s in "${ss[@]}"; do
          [ -d "$a/$s" ] && echo "      - ./$a/$s:/var/www/$a/$s:ro" || warn "[$a] folder statis '$s' tidak ada — dilewati"
        done
      fi
    done
    for a in "${static[@]}"; do echo "      - ./docker/static/$a:/var/www/$a/static:ro"; done
    echo
    echo "networks:"
    echo "  app:"
    if [ -n "$NETWORK_SUBNET" ]; then
      echo "    ipam:"
      echo "      config:"
      echo "        - subnet: $NETWORK_SUBNET"
    fi
    printf '\nvolumes:\n'; for e in $(engines_used); do printf '  %s:\n' "${E_VOL[$e]}"; done
    if [ "$HAS_REDIS" = 1 ]; then printf '  redis_data:\n'; fi
  } > docker-compose.yml
}

cmd_gen() {
  guard_handwritten; load
  if needs_redis; then HAS_REDIS=1; fi
  gen_templates; gen_nginx_confs; gen_env; gen_compose
  info "Dihasilkan: docker-compose.yml, docker/, .env  (stack '$STACK_NAME', ${#APPS[@]} app)"
}

# ------------------------------------------------------------------ deploy
FAILED=()
step() { local label="$1"; shift; if "$@"; then :; else warn "GAGAL: $label"; FAILED+=("$label"); fi; }
phprun() { local a="$1"; shift; dc run --rm --no-deps --user www-data "$a" "$@"; }

patch_ci_db() {   # kredensial hardcode di application/**/config/database.php -> getenv(); siapkan folder tulis
  local a="$1" f found=0 appdir
  while IFS= read -r f; do
    found=1; appdir="$(dirname "$(dirname "$f")")"
    if [ "$(engine "$a")" != none ] && ! grep -q "getenv('DB_HOST')" "$f"; then
      sed -i "s|'hostname' => '[^']*'|'hostname' => getenv('DB_HOST') ?: 'mysql'|; s|'username' => '[^']*'|'username' => getenv('DB_USERNAME')|; s|'password' => '[^']*'|'password' => getenv('DB_PASSWORD')|; s|'database' => '[^']*'|'database' => getenv('DB_DATABASE')|" "$f"
      info "[$a] database.php diubah ke getenv(): $f"
    fi
    if [ "$(engine "$a")" != none ] && ! grep -q "getenv('DB_DRIVER')" "$f"; then   # engine= di apps.list menentukan driver (env DB_DRIVER)
      sed -i "s|'dbdriver' => '[^']*'|'dbdriver' => getenv('DB_DRIVER') ?: 'mysqli'|" "$f"
    fi
    mkdir -p "$appdir/logs" "$appdir/cache" "$appdir/assets/images" 2>/dev/null || true
    chmod -R u+rwX,g+rwX "$appdir/logs" "$appdir/cache" "$appdir/assets/images" 2>/dev/null || true
  done < <(find "$a/application" -path '*config/database.php' -not -path '*/vendor/*' 2>/dev/null)
  [ "$found" = 1 ] || [ "$(engine "$a")" = none ] || warn "[$a] database.php tidak ditemukan — atur koneksi DB manual (host: ${E_HOST[$(engine "$a")]})"
}

envkv() {   # $1=file $2=KEY $3=nilai [$4=force]; tanpa force nilai yang sudah terisi dipertahankan
  local f="$1" k="$2" v="$3"
  if grep -qE "^$k=" "$f"; then
    [ "${4:-}" = force ] || ! grep -qE "^$k=.+" "$f" || return 0
    run sed -i "s|^$k=.*|$k=$v|" "$f"
  else
    run sh -c 'printf "%s=%s\n" "$1" "$2" >> "$0"' "$f" "$k" "$v"
  fi
}

reverb_env() {   # kredensial Reverb (sekali) + VITE_REVERB_* publik (ditanam saat npm run build)
  local a="$1" f="$1/.env"
  envkv "$f" BROADCAST_CONNECTION reverb force
  envkv "$f" REVERB_APP_ID "$a"
  envkv "$f" REVERB_APP_KEY "$(rand)"
  envkv "$f" REVERB_APP_SECRET "$(rand)"
  envkv "$f" VITE_REVERB_APP_KEY '"${REVERB_APP_KEY}"' force
  envkv "$f" VITE_REVERB_HOST "${A_DOMAIN[$a]%%,*}" force
  envkv "$f" VITE_REVERB_PORT 443 force
  envkv "$f" VITE_REVERB_SCHEME https force
  info "[$a] Reverb: wss://${A_DOMAIN[$a]%%,*}/app/... -> service $a-reverb"
}

phpnode_image() {   # $1=app $2=tag $3=versi node. Base = image PHP app (Debian bookworm; glibc sama dengan node:*-bookworm-slim)
  [ "${DRY_RUN:-0}" = 1 ] && { echo "   [dry-run] docker build $2"; return 0; }
  docker build -q -t "$2" --build-arg BASE="$STACK_NAME-php:$(phpver "$1")" --build-arg NODE="$3" - >/dev/null <<'EOF'
ARG BASE
ARG NODE
FROM node:${NODE}-bookworm-slim AS node
FROM ${BASE}
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
EOF
}

ensure_env() {   # semua tipe app. Memakai .env = ada template .env.* di project (atau Laravel / `env` CI4); tidak memakai -> lanjut
  local a="$1" f t=""
  [ ! -f "$a/.env" ] || return 0
  # urutan: template production dulu, lalu contoh, lalu .env.* lain; file lokal/test/cadangan bukan template
  for f in "$a"/.env.production "$a"/.env.prod "$a"/.env.example "$a"/.env.sample "$a"/.env.dist "$a"/.env.template "$a"/.env.*; do
    case "$f" in *.local|*.testing|*.test|*.bak|*.backup|*.old|*~) continue;; esac
    if [ -f "$f" ]; then t="$f"; break; fi
  done
  if [ -z "$t" ] && [ "${A_TYPE[$a]}" = ci4 ] && [ -f "$a/env" ]; then t="$a/env"; fi
  if [ -n "$t" ]; then
    run cp "$t" "$a/.env"
    warn "[$a] .env belum ada -> dibuat dari ${t#"$a"/} — cek isinya (mode debug mati; kredensial DB otomatis dari compose)"
  elif [ "${A_TYPE[$a]}" = laravel ]; then warn "[$a] .env tidak ada dan tidak ada template .env.* di project"
  fi
  return 0
}

deploy_laravel() {
  local a="$1" nodev b
  info "[$a] Laravel (PHP $(phpver "$a"))"
  mkdir -p "$a"/storage/app/public "$a"/storage/framework/{cache/data,sessions,views} "$a"/storage/logs "$a"/bootstrap/cache
  if [ -f "$a/.env" ] && ! own_url "$a" "$(sed -n 's/^APP_URL=["'\'']\{0,1\}\([^"'\'']*\).*/\1/p' "$a/.env" | head -1)"; then
    envkv "$a/.env" APP_URL "$(url "$a")" force; info "[$a] APP_URL -> $(url "$a")"
  fi
  # cache config lama menanam kredensial DB lama; buang dulu supaya key:generate/migrate memakai env container
  run rm -f "$a/bootstrap/cache/config.php"
  step "$a: composer install" phprun "$a" composer install --no-dev --optimize-autoloader --no-interaction
  if has_reverb "$a" && [ -f "$a/.env" ]; then reverb_env "$a"; fi
  b="$(opt "$a" build 1)"; nodev="$(opt "$a" node 20)"
  if [ "$b" != 0 ] && [ -f "$a/package.json" ] && grep -q '"build"' "$a/package.json"; then
    local npmcmd='if [ -f package-lock.json ]; then npm ci; else npm install; fi && npm run build'
    if grep -q 'vite-plugin-wayfinder' "$a/package.json"; then
      # plugin Wayfinder memanggil `php artisan wayfinder:generate` saat build -> PHP + Node dalam satu image
      local img="$STACK_NAME-phpnode:$(phpver "$a")-node$nodev"
      step "$a: image php+node" phpnode_image "$a" "$img" "$nodev"
      step "$a: build frontend" run docker run --rm -u "$APP_UID:$APP_GID" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
        -v "$ROOT/$a:/var/www/$a" -w "/var/www/$a" "$img" sh -c "$npmcmd"
    else
      step "$a: build frontend" run docker run --rm -u "$APP_UID:$APP_GID" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
        -v "$ROOT/$a:/app" -w /app "node:$nodev-alpine" sh -c "$npmcmd"
    fi
  fi
  grep -qE '^APP_KEY=.+' "$a/.env" 2>/dev/null || step "$a: key:generate" phprun "$a" php artisan key:generate --force
  if grep -q 'jwt-auth' "$a/composer.json" 2>/dev/null && ! grep -qE '^JWT_SECRET=.+' "$a/.env" 2>/dev/null; then
    step "$a: jwt:secret" phprun "$a" php artisan jwt:secret --force
  fi
  phprun "$a" php artisan storage:link >/dev/null 2>&1 || true
  # SQLite: file database harus ada sebelum migrate (artisan tidak bisa bertanya di sini)
  if [ "$(engine "$a")" = none ] && grep -qE '^DB_CONNECTION=sqlite' "$a/.env" 2>/dev/null \
     && ! grep -qE '^DB_DATABASE=.+' "$a/.env" 2>/dev/null && [ ! -f "$a/database/database.sqlite" ] && [ -d "$a/database" ]; then
    run touch "$a/database/database.sqlite"; info "[$a] database/database.sqlite dibuat"
  fi
  if want_migrate "$a" migrations; then step "$a: migrate" app_migrate "$a"; else info "[$a] migrate dilewati"; fi
  # seed=1: dijalankan SETIAP deploy -> seeder app harus aman diulang (cek dulu sebelum insert)
  if [ "$(opt "$a" seed 0)" = 1 ]; then step "$a: db:seed" phprun "$a" php artisan db:seed --force; fi
  step "$a: config:cache" phprun "$a" php artisan config:cache
  phprun "$a" php artisan view:cache  || warn "[$a] view:cache dilewati (cek nama komponen/view — Linux peka huruf besar-kecil)"
  phprun "$a" php artisan route:cache || warn "[$a] route:cache dilewati (nama route dobel / closure)"
}

want_migrate() {   # $1=app $2=tabel catatan migrasi framework. auto: lewati bila database berisi skema dari dump tanpa tabel itu
  local a="$1" m db tables hasmig; m="$(opt "$a" migrate auto)"; db="$(dbname "$a")"
  [ "$m" = auto ] || { [ "$m" = 1 ]; return; }
  [ "$(engine "$a")" != none ] || return 0   # SQLite / tanpa server: tidak bisa dicek, migrate jalan (migrate=0 untuk melewati)
  tables="$(db_num "$(engine "$a")" tables "$db")"
  hasmig="$(db_num "$(engine "$a")" has_table "$db" "$2")"
  if [ "${tables:-0}" -gt 0 ] && [ "${hasmig:-0}" = 0 ]; then
    warn "[$a] database '$db' sudah berisi $tables tabel tetapi TANPA tabel '$2' (skema dari dump) — migrate DILEWATI. Paksa dengan migrate=1 di apps.list."
    return 1
  fi
}

app_migrate() {   # migration framework ke database app (deploy, dan dbmigrate untuk membuat skema di mesin tujuan)
  case "${A_TYPE[$1]}" in
    laravel) phprun "$1" php artisan migrate --force;;
    ci4)     phprun "$1" php spark migrate --all;;
    yii)     phprun "$1" php yii migrate --interactive=0;;
    django)  dc run --rm --no-deps "$1" python manage.py migrate --noinput;;
    *)       warn "[$1] tipe ${A_TYPE[$1]} tidak punya migration"; return 1;;
  esac
}

sed_re() { printf '%s' "$1" | sed 's/[][\.*^$|/]/\\&/g'; }   # teks -> regex sed literal

ci3_base_url() {   # $config['base_url'] = domain pertama di apps.list; teks lama yang sama di config.php (mis. app_url) ikut diganti
  local a="$1" f old new; new="$(url "$a")/"
  while IFS= read -r f; do
    if ! grep -qE "^[[:space:]]*\\\$config\['base_url'\][[:space:]]*=[[:space:]]*'[^']*'[[:space:]]*;" "$f"; then
      warn "[$a] base_url di $f bukan teks biasa (mis. dihitung dari \$_SERVER) — tidak diubah"; continue
    fi
    old="$(sed -n "s/^[[:space:]]*\$config\['base_url'\][[:space:]]*=[[:space:]]*'\([^']*\)'.*/\1/p" "$f" | head -1)"
    [ "$old" != "$new" ] || continue
    if [ -n "$old" ] && own_url "$a" "$old"; then continue; fi   # domain kedua di apps.list: biarkan
    if [ -n "$old" ]; then run sed -i "s|'$(sed_re "$old")'|'$new'|g" "$f"
    else run sed -i "s|^\([[:space:]]*\$config\['base_url'\][[:space:]]*=[[:space:]]*\)''|\1'$new'|" "$f"; fi
    info "[$a] base_url ${old:-(kosong)} -> $new  ($f)"
  done < <(find "$a/application" -path '*config/config.php' -not -path '*/vendor/*' 2>/dev/null)
}

deploy_ci3() {
  local a="$1"
  info "[$a] CodeIgniter 3 $(ci_version "$a") (PHP $(phpver "$a"))"
  patch_ci_db "$a"
  ci3_base_url "$a"
}

deploy_ci4() {   # baseURL + kredensial DB lewat env container (lihat emit_php_service)
  local a="$1"
  info "[$a] CodeIgniter 4 (PHP $(phpver "$a"))"
  mkdir -p "$a"/writable/{cache,logs,session,uploads}
  [ ! -f "$a/composer.json" ] || step "$a: composer install" phprun "$a" composer install --no-dev --optimize-autoloader --no-interaction
  if want_migrate "$a" migrations; then step "$a: migrate" app_migrate "$a"; else info "[$a] migrate dilewati"; fi
}

deploy_yii() {   # basic: config/db.php | advanced: php init (Production) + common/config/main-local.php
  local a="$1" f="$1/config/db.php" wr; wr="$(webroot "$1")"
  info "[$a] Yii2 $(yii_adv "$a" && echo advanced || echo basic) (PHP $(phpver "$a"))"
  [ ! -f "$a/composer.json" ] || step "$a: composer install" phprun "$a" composer install --no-dev --optimize-autoloader --no-interaction
  if yii_adv "$a"; then
    f="$a/common/config/main-local.php"
    [ -f "$a/$wr/index.php" ] || step "$a: php init" phprun "$a" php init --env=Production --overwrite=n
    mkdir -p "$a"/{frontend,backend,console}/runtime "$a"/{frontend,backend}/web/assets
  else
    mkdir -p "$a/runtime" "$a/web/assets"
  fi
  if [ "$(engine "$a")" = none ]; then :   # tanpa server database: main-local.php dibiarkan
  elif [ -f "$f" ] && ! grep -q "getenv('DB_HOST')" "$f"; then
    run sed -i "s|'dsn' => '[^']*'|'dsn' => (getenv('DB_CONNECTION') ?: 'mysql') . ':host=' . (getenv('DB_HOST') ?: 'mysql') . ';dbname=' . getenv('DB_DATABASE')|; s|'username' => '[^']*'|'username' => getenv('DB_USERNAME')|; s|'password' => '[^']*'|'password' => getenv('DB_PASSWORD')|" "$f"
    info "[$a] ${f#"$a"/} diubah ke getenv()"
  elif [ -f "$f" ] && grep -q "'dsn' => 'mysql:host=' \. (getenv" "$f"; then   # hasil stack.sh lama: driver masih tetap mysql
    run sed -i "s|'dsn' => 'mysql:host=' \.|'dsn' => (getenv('DB_CONNECTION') ?: 'mysql') . ':host=' .|" "$f"
  fi
  if grep -qE "define\('YII_DEBUG', *true\)" "$a/$wr/index.php" 2>/dev/null; then warn "[$a] $wr/index.php masih YII_DEBUG=true / YII_ENV=dev — matikan untuk production"; fi
  if want_migrate "$a" migration; then step "$a: migrate" app_migrate "$a"; else info "[$a] migrate dilewati"; fi
}

deploy_py() {   # dependensi sudah terpasang saat build image
  local a="$1"
  info "[$a] ${A_TYPE[$a]} (Python $(opt "$a" py "$(py_version "$a")"), entry $(py_entry "$a"))"
  [ "${A_TYPE[$a]}" = django ] || return 0
  if grep -rqsE '^ALLOWED_HOSTS *= *\[ *\]' --include=settings.py "$a"; then
    warn "[$a] ALLOWED_HOSTS kosong — isi dengan ${A_DOMAIN[$a]%%,*} (env APP_URL tersedia di container)"
  fi
  if want_migrate "$a" django_migrations; then step "$a: migrate" app_migrate "$a"; else info "[$a] migrate dilewati"; fi
  if dj_nginx "$a"; then   # STATIC_ROOT di container = docker/static/<app> di host, disajikan nginx
    step "$a: collectstatic" dc run --rm --no-deps -v "$ROOT/docker/static/$a:$(dj_static_dir "$a")" "$a" python manage.py collectstatic --noinput --clear
    info "[$a] statis $(dj_static_url "$a") -> nginx (docker/static/$a)"
  else warn "[$a] STATIC_ROOT tidak ditemukan di settings — statis tidak disajikan nginx (isi STATIC_ROOT atau static_root=staticfiles)"; fi
}

deploy_js() {
  local a="$1"
  info "[$a] ${A_TYPE[$a]}$(js_framework "$a") (port $(port "$a"))"
  if ! grep -rqsE '(process|Bun)\.env\.PORT' --include='*.js' --include='*.ts' --include='*.mjs' --exclude-dir=node_modules "$a"; then
    warn "[$a] kode tidak membaca process.env.PORT — pastikan app listen di 0.0.0.0:$(port "$a") (atau isi port= di apps.list)"
  fi
}

app_services() {   # semua service compose milik satu app
  echo "$1"; has_queue "$1" && echo "$1-queue"; has_schedule "$1" && echo "$1-scheduler"; has_reverb "$1" && echo "$1-reverb"
  if ! is_php "$1"; then [ -z "$(worker_cmd "$1")" ] || echo "$1-worker"; [ -z "$(beat_cmd "$1")" ] || echo "$1-beat"; fi
  return 0
}

nginx_stale() {   # folder app dihapus lalu dibuat lagi (clone ulang) -> nginx tetap memegang folder LAMA yang kosong: 403 / 404
  local id l i want="" dsts=()
  id="$(docker compose ps -q nginx 2>/dev/null)"; [ -n "$id" ] || return 1
  while IFS= read -r l; do   # bind mount menunjuk inode yang sama di host dan di container; beda = folder sudah diganti
    [ -n "$l" ] || continue
    i="$(stat -c %i "${l%% *}" 2>/dev/null)" || continue
    want+="$i"$'\n'; dsts+=("${l#* }")
  done < <(docker inspect "$id" --format '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}} {{.Destination}}{{"\n"}}{{end}}{{end}}')
  [ "${#dsts[@]}" -gt 0 ] && [ "$want" != "$(docker exec "$id" stat -c %i "${dsts[@]}" 2>/dev/null)"$'\n' ]
}

cmd_deploy() {   # tanpa argumen = semua app; "deploy app1 [app2]" = hanya app itu (app lain & database tidak di-restart)
  guard_handwritten; load
  docker info >/dev/null 2>&1 || [ "${DRY_RUN:-0}" = 1 ] || die "tidak bisa mengakses docker (user harus anggota grup docker)"
  local a n f e dd dbsvcs=() sel=("$@")
  for a in "${sel[@]}"; do [ -n "${A_TYPE[$a]:-}" ] || die "app '$a' tidak ada di apps.list"; done
  [ "${#sel[@]}" -gt 0 ] || sel=("${APPS[@]}")
  cmd_gen
  for a in "${sel[@]}"; do ensure_env "$a"; done   # sebelum build image: build frontend / image app ikut membaca .env
  cmd_gen   # ulang: queue/redis dideteksi dari .env app, yang baru ada setelah ensure_env (deploy pertama)
  info "Salin dump SQL (dump= di apps.list, <app>.sql di root stack, atau satu *.sql di folder app)"
  for e in $(engines_used); do dbsvcs+=("${E_HOST[$e]}"); done
  for a in "${sel[@]}"; do
    [ "$(engine "$a")" != none ] || continue   # SQLite / tanpa server: tidak ada dump untuk diimpor
    dd="docker/$(engine "$a")/dumps"
    f="$(opt "$a" dump "")"
    if [ -n "$f" ]; then   # dump=path: relatif ke folder app, lalu ke root stack
      if [ -f "$a/$f" ]; then f="$a/$f"; elif [ ! -f "$f" ]; then die "[$a] dump=$f tidak ditemukan (dicari di $a/$f dan $ROOT/$f)"; fi
      cp -f "$f" "$dd/$(dbname "$a").sql"; info "[$a] dump $f -> $dd/$(dbname "$a").sql"
      continue
    fi
    [ -f "$dd/$(dbname "$a").sql" ] && continue
    for f in "./$a.sql" "./$(dbname "$a").sql"; do   # dump di root stack (mis. /var/www/bak/blog.sql)
      if [ -f "$f" ]; then
        cp "$f" "$dd/$(dbname "$a").sql"; info "[$a] dump $f -> $dd/$(dbname "$a").sql"; continue 2
      fi
    done
    n="$(find "$a" -maxdepth 1 -name '*.sql' 2>/dev/null | wc -l)"
    if [ "$n" = 1 ]; then cp "$a"/*.sql "$dd/$(dbname "$a").sql"; info "[$a] dump -> $dd/$(dbname "$a").sql"
    elif [ "$n" -gt 1 ]; then warn "[$a] ada $n file .sql — salin manual yang benar ke $dd/$(dbname "$a").sql"; fi
  done

  for a in "${sel[@]}"; do   # engine=pgsql + dump berformat MySQL: disisihkan dari impor psql, diimpor lewat konversi (lib/dbimport.sh)
    [ "$(engine "$a")" = pgsql ] || continue
    f="docker/pgsql/dumps/$(dbname "$a").sql"
    if [ -f "$f" ] && dump_is_mysql "$f"; then
      mv -f "$f" "${f%.sql}.mysql.sql"; info "[$a] dump berformat MySQL -> ${f%.sql}.mysql.sql (dikonversi ke PostgreSQL)"
    fi
  done

  if [ "$#" -gt 0 ]; then
    info "Build image (${sel[*]})"; dc build "${sel[@]}"
    [ "$HAS_REDIS" != 1 ] || dbsvcs+=(redis)   # kosong (semua app engine=none) = jangan jalankan apa pun: tanpa nama, compose menyalakan SEMUA
    if [ "${#dbsvcs[@]}" -gt 0 ]; then info "Start database (tanpa recreate): ${dbsvcs[*]}"; dc up -d --wait --no-recreate "${dbsvcs[@]}"; fi
  else
    info "Build image"; dc build
    if [ "${#dbsvcs[@]}" -gt 0 ]; then info "Start database: ${dbsvcs[*]}"; dc up -d --wait "${dbsvcs[@]}"; fi
  fi
  info "Sinkron database & user"
  for e in $(engines_used); do db_sync "$e"; done
  for a in "${sel[@]}"; do
    [ "$(engine "$a")" != pgsql ] || [ ! -f "docker/pgsql/dumps/$(dbname "$a").mysql.sql" ] || step "$a: impor dump MySQL" import_mysql_dump "$a"
  done

  for a in "${sel[@]}"; do
    case "${A_TYPE[$a]}" in
      laravel|ci3|ci4|yii) "deploy_${A_TYPE[$a]}" "$a";;
      node|bun) deploy_js "$a";;
      *) deploy_py "$a";;
    esac
  done

  local svcs=()
  if [ "$#" -gt 0 ]; then
    for a in "${sel[@]}"; do mapfile -t -O "${#svcs[@]}" svcs < <(app_services "$a"); done
    info "Jalankan service: ${svcs[*]}"; dc up -d --no-deps "${svcs[@]}"
    # app baru = mount volume baru di nginx; compose hanya me-recreate nginx bila config-nya berubah
    info "Sinkron nginx (recreate hanya bila compose berubah)"; dc up -d --no-deps nginx
  else
    info "Jalankan semua service"; dc up -d
    for a in "${APPS[@]}"; do mapfile -t -O "${#svcs[@]}" svcs < <(app_services "$a" | tail -n +2); done
  fi
  if [ "${DRY_RUN:-0}" != 1 ] && nginx_stale; then
    warn "nginx memegang folder app versi lama (folder dihapus lalu dibuat lagi) -> nginx dibuat ulang"
    dc up -d --no-deps --force-recreate nginx
  fi
  [ "${DRY_RUN:-0}" = 1 ] || sleep 4
  # worker/reverb (dan app tunggal: php-fpm) dibaca ulang supaya config:cache baru terpakai
  [ "${#svcs[@]}" -gt 0 ] && dc restart "${svcs[@]}" >/dev/null || true
  # container yang dibuat ulang / di-restart bisa dapat IP baru; nginx menyimpan IP lama -> reload SETELAH restart agar tidak 502
  dc exec -T nginx nginx -s reload >/dev/null 2>&1 || true
  dc ps
  cmd_test || true

  echo
  if [ "${#FAILED[@]}" -gt 0 ]; then
    warn "Selesai dengan ${#FAILED[@]} langkah gagal:"; printf '   - %s\n' "${FAILED[@]}" >&2; exit 1
  fi
  for a in "${sel[@]}"; do rm -f "docker/dbmigrated/$a"; done   # app sudah memakai database hasil dbmigrate
  info "Selesai. Jangan lupa trusted proxy di app Laravel: gateway network = $(gateway)"
}

gateway() { [ "${DRY_RUN:-0}" = 1 ] && { echo "<gateway>"; return; }; docker network inspect "${STACK_NAME}_app" --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || echo "?"; }

cmd_test() {
  load; local a d out
  info "Tes lokal (lewat container nginx, tanpa DNS)"
  for a in "${APPS[@]}"; do
    d="${A_DOMAIN[$a]%%,*}"
    if [ "${DRY_RUN:-0}" = 1 ]; then echo "   [dry-run] wget Host:$d"; continue; fi
    if is_php "$a"; then out="$(docker compose exec -T nginx wget -S -O /dev/null --header="Host: $d" http://127.0.0.1/ 2>&1 | grep -m1 'HTTP/' || true)"
    else out="$(docker compose exec -T nginx wget -S -O /dev/null "http://$a:$(port "$a")/" 2>&1 | grep -m1 'HTTP/' || true)"; fi
    printf '   %-24s %-34s %s\n' "$a" "$d" "${out:-tidak ada respons}"
  done
}

# ------------------------------------------------------------------ adopt   (backup / dbinfo: lib/db.sh)
conf_default() {   # isi KEY di stack.conf hanya bila belum berisi
  local k="$1" v="$2"; [ -n "$v" ] || return 0
  if grep -qE "^$k=.+" stack.conf; then return 0
  elif grep -qE "^$k=" stack.conf; then sed -i "s|^$k=.*|$k=$v|" stack.conf
  else echo "$k=$v" >> stack.conf; fi
}

cmd_adopt() {
  # Memindahkan setup docker-compose BUATAN TANGAN (service MySQL bernama "mysql") ke stack.sh dengan aman:
  #  backup database -> hentikan stack lama -> arsipkan compose + docker/ lama -> (lalu: stack.sh deploy)
  local reset=0; [ "${1:-}" = "--reset-db" ] && reset=1
  [ -f docker-compose.yml ] || die "tidak ada docker-compose.yml di $ROOT — tidak ada yang diadopsi (pakai: init lalu deploy)"
  ! grep -q 'DIHASILKAN oleh stack.sh' docker-compose.yml || die "docker-compose.yml sudah buatan stack.sh — adopt hanya untuk setup manual"
  [ -f apps.list ] || die "apps.list belum ada. Buat dulu, mis.:
       portal          laravel  portal.example.com          php=8.2 db=dbportal
       laundry      ci3      laundry.example.com      db=db_laundry static=assets
     (db= HARUS sama dengan nama database yang berjalan sekarang)"
  [ "${DRY_RUN:-0}" = 1 ] || docker info >/dev/null 2>&1 || die "tidak bisa mengakses docker (user harus anggota grup docker)"

  local cid="" oldnet="" oldport="" oldsubnet="" oldvol="" proj=""
  if [ "${DRY_RUN:-0}" != 1 ]; then
    cid="$(docker compose ps -q mysql 2>/dev/null | head -n1)"
    [ -n "$cid" ] || die "container MySQL lama tidak berjalan. Jalankan dulu: docker compose up -d mysql   (backup butuh MySQL hidup)"
    oldport="$(docker compose port mysql 3306 2>/dev/null | sed 's/.*://' | head -n1 || true)"
    oldnet="$(docker inspect "$cid" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')"
    [ -z "$oldnet" ] || oldsubnet="$(docker network inspect "$oldnet" --format '{{(index .IPAM.Config 0).Subnet}}' 2>/dev/null || true)"
    oldvol="$(docker inspect "$cid" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/mysql"}}{{.Name}}{{end}}{{end}}')"
  fi
  proj="$(sed -n 's/^name:[[:space:]]*//p' docker-compose.yml | head -n1)"

  if [ ! -f stack.conf ]; then CONF_MYSQL_PORT="$oldport" CONF_SUBNET="$oldsubnet" write_stack_conf; info "stack.conf dibuat (port MySQL host: ${oldport:-tidak ada}, subnet: ${oldsubnet:-otomatis})"
  else conf_default MYSQL_HOST_PORT "$oldport"; conf_default NETWORK_SUBNET "$oldsubnet"; fi
  load

  local ts ad a f
  ts="$(date +%Y%m%d-%H%M%S)"; ad="backup-adopt-$ts"
  info "Backup ke $ROOT/$ad (database app + semua database + konfigurasi lama)"
  mkdir -p "$ad"; chmod 700 "$ad"

  mysql_dump_all_gz "$ad/all-databases.sql.gz" || die "backup semua database gagal — tidak ada yang diubah"
  local rc nsql
  for a in "${APPS[@]}"; do
    mysql_dump "$(dbname "$a")" "$ad/$(dbname "$a").sql" && rc=0 || rc=$?
    if [ "$rc" = 2 ]; then   # database belum pernah dibuat di MySQL lama (app belum pernah dijalankan)
      nsql="$(find "$a" -maxdepth 1 -name '*.sql' 2>/dev/null | wc -l)"
      warn "[$a] database '$(dbname "$a")' belum ada di MySQL lama — dilewati (dibuat + diimpor saat deploy)"
      if [ ! -f "./$(dbname "$a").sql" ] && [ "$nsql" != 1 ]; then
        warn "[$a] PERHATIAN: tidak ada dump untuk diimpor (butuh ./$(dbname "$a").sql atau tepat satu *.sql di folder $a/, ditemukan $nsql)"
      fi
      continue
    elif [ "$rc" != 0 ]; then
      die "backup database '$(dbname "$a")' gagal — tidak ada yang diubah. Cek db= di apps.list (harus sama dengan nama database yang berjalan)."
    fi
    info "[$a] $(dbname "$a").sql  $( [ "${DRY_RUN:-0}" = 1 ] || du -h "$ad/$(dbname "$a").sql" | cut -f1 )"
  done
  { echo "# db  tabel  baris_perkiraan  (sebelum adopt)"; cmd_dbinfo; } 2>&1 | tee "$ad/dbinfo-sebelum.txt"
  cp -p docker-compose.yml "$ad/docker-compose.lama.yml"
  [ ! -f .env ] || { cp -p .env "$ad/env.lama"; chmod 600 "$ad/env.lama"; }

  # file dump di root stack (nama = <db>.sql) -> dibaca deploy; file lama dengan nama sama diamankan dulu
  for a in "${APPS[@]}"; do
    f="./$(dbname "$a").sql"
    [ -f "$ad/$(dbname "$a").sql" ] || [ "${DRY_RUN:-0}" = 1 ] || continue   # app yang databasenya belum ada: tidak ada backup
    [ ! -f "$f" ] || run mv "$f" "$ad/$(dbname "$a").sql.sebelumnya"
    run cp "$ad/$(dbname "$a").sql" "$f"; run chmod 600 "$f"
  done

  info "Menghentikan stack lama (data MySQL tetap di volume${oldvol:+ $oldvol})"
  dc down
  if [ "$reset" = 1 ]; then
    if [ -n "$oldvol" ]; then warn "--reset-db: volume $oldvol dihapus; database diisi ulang dari dump"; run docker volume rm "$oldvol"
    else warn "--reset-db: nama volume tidak terdeteksi, dilewati"; fi
  fi
  run rm -f docker-compose.yml   # salinan ada di $ad/docker-compose.lama.yml
  [ ! -d docker ] || run mv docker "$ad/docker-lama"

  echo
  info "Adopsi siap. Stack lama sudah berhenti (aplikasi mati sampai deploy selesai)."
  echo "   Lanjut :  $0 deploy        # lalu: $0 dbinfo  (bandingkan dengan $ad/dbinfo-sebelum.txt)"
  [ "$reset" = 1 ] || echo "   Volume MySQL lama${oldvol:+ ($oldvol)} dipakai ulang bila namanya sama dengan ${STACK_NAME}_mysql_data; bila beda/kosong, database diimpor dari dump di root stack."
  echo "   Kembali ke setup lama bila gagal:"
  echo "     docker compose down 2>/dev/null; cp $ad/docker-compose.lama.yml docker-compose.yml; [ -d docker ] && mv docker docker-baru; mv $ad/docker-lama docker; docker compose up -d"
}

cmd_status() { load; dc ps; echo "gateway network: $(gateway)"; }
cmd_run()    { load; local a="${1:?pakai: stack.sh run <app> <perintah...>}"; shift; [ -n "${A_TYPE[$a]:-}" ] || die "app '$a' tidak ada"
  # XDG_CONFIG_HOME: tinker (psysh) menulis ke ~/.config, sedangkan home www-data (/var/www) tidak bisa ditulisi -> exit 1
  if is_php "$a"; then dc run --rm --no-deps --user www-data -e XDG_CONFIG_HOME=/tmp "$a" "$@"; else dc run --rm --no-deps "$a" "$@"; fi; }
cmd_logs()   { load; dc logs --tail=80 "$@"; }
cmd_unrelease() {   # <app>: hentikan + lepas dari apps.list; folder app TETAP. Data kosong/sedikit (<= UNRELEASE_MAX_ROWS baris, default 100) ikut dihapus
  guard_handwritten; load
  local a="${1:-}" e db b rows why=""
  [ -n "${A_TYPE[$a]:-}" ] || die "app '$a' tidak ada di apps.list"
  e="$(engine "$a")"; db="$(dbname "$a")"
  if [ "$e" != none ]; then
    for b in "${APPS[@]}"; do
      [ "$b" = "$a" ] || [ "$(engine "$b")" != "$e" ] || [ "$(dbname "$b")" != "$db" ] || why="database juga dipakai app $b"
    done
    if [ -z "$why" ]; then
      rows="$(db "$e" counts "$db" 2>/dev/null | awk -F'\t' '{ n += $2 } END { print n + 0 }')" || rows=""   # gagal baca = jangan hapus
      if [ -z "$rows" ]; then why="database tidak terbaca (service ${E_HOST[$e]} mati?)"
      elif [ "$rows" -gt "${UNRELEASE_MAX_ROWS:-100}" ]; then why="berisi $rows baris"; fi
    fi
  fi
  local svcs=(); mapfile -t svcs < <(app_services "$a")
  info "Hentikan service: ${svcs[*]}"; dc stop "${svcs[@]}"; dc rm -f "${svcs[@]}"
  if [ -n "$why" ]; then
    info "[$a] data DIPERTAHANKAN ($why): database '$db' dan volume tidak disentuh"
  else
    if [ "$e" != none ]; then cmd_backup "$a"; db "$e" drop "$db"; info "[$a] database '$db' dihapus (backup terakhir di backups/)"; fi
    run rm -rf "docker/sessions/$a" "docker/static/$a" ".panel/history/$a" || warn "[$a] sebagian volume tidak bisa dihapus"
  fi
  rm -f "docker/dbmigrated/$a" ".panel/deployed/$a"
  awk -v a="$a" '$1 != a' apps.list > apps.list.tmp; cp -f apps.list apps.list.bak; mv -f apps.list.tmp apps.list
  info "[$a] dihapus dari apps.list (folder $a tidak dihapus)"
  if grep -qvE '^[[:space:]]*(#|$)' apps.list; then
    "${BASH_SOURCE[0]}" gen; dc up -d --no-deps nginx; dc exec -T nginx nginx -s reload >/dev/null 2>&1 || true
  else warn "apps.list kosong sekarang -> compose tidak diperbarui"; fi
}
cmd_down()   { load; warn "Menghentikan stack (data database tetap aman; TANPA -v)"; dc down; }

case "${1:-help}" in
  init)   shift; cmd_init "$@";;
  detect) cmd_detect;;
  type)   detect_type "${2:-.}";;   # dipakai panel: tipe satu folder
  gen)    cmd_gen;;
  deploy) shift; cmd_deploy "$@";;
  status) cmd_status;;
  test)   cmd_test;;
  run)    shift; cmd_run "$@";;
  logs)   shift; cmd_logs "$@";;
  down)   cmd_down;;
  unrelease) cmd_unrelease "${2:-}";;
  backup) cmd_backup "${2:-}";;
  dbinfo) cmd_dbinfo;;
  adopt)  shift; cmd_adopt "$@";;
  dbmigrate) shift; cmd_dbmigrate "$@";;
  reload) load; dc exec -T nginx nginx -s reload;;
  *) sed -n '2,16p' "${BASH_SOURCE[0]}";;
esac
