case "$F" in "$R"/?*) ;; *) echo outside; exit 1;; esac
[ -f "$F" ] || { echo notfile; exit 1; }
[ "$(stat -c %s "$F")" -le 2097152 ] || { echo toobig; exit 1; }
echo "$F"
