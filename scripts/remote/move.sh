case "$(basename -- "$from")" in ""|.|..|*/*) echo "nama tidak valid"; exit 1;; esac
case "$F" in "$R"/?*) ;; *) echo "di luar $R — pakai Terminal"; exit 1;; esac
case "$T/" in "$R"/*) ;; *) echo "tujuan di luar $R — pakai Terminal"; exit 1;; esac
[ -e "$F" ] || [ -L "$F" ] || { echo "tidak ada: $F"; exit 1; }
[ -d "$T" ] || { echo "bukan folder: $T"; exit 1; }
case "$T/" in "$F"/*) echo "tidak bisa memindah folder ke dalam dirinya sendiri"; exit 1;; esac
if [ -e "$T/$(basename "$F")" ]; then echo "sudah ada: $T/$(basename "$F")"; exit 1; fi
mv -n -- "$F" "$T/" && echo "dipindah: $F -> $T/"
