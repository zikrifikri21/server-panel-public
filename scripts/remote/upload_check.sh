case "$D/" in "$R"/*) ;; *) echo "di luar $R — pakai Terminal"; exit 1;; esac
[ "$D" != / ] || D=
[ -w "${D:-/}" ] || { echo "tidak bisa menulis ke ${D:-/}"; exit 1; }
bad=0
for p; do
  T=$(realpath -m -- "$D/$p")
  case "$T" in "$R"/?*) ;; *) echo "di luar $R: $p"; bad=1; continue;; esac
  if [ -e "$T" ] || [ -L "$D/$p" ]; then echo "sudah ada: $D/$p"; bad=1; continue; fi
  x=$(dirname -- "$T"); while [ ! -e "$x" ]; do x=$(dirname -- "$x"); done
  [ -d "$x" ] || { echo "bukan folder: $x"; bad=1; }
done
[ $bad = 0 ] && echo "ok $D"
