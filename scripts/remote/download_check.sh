for P in "$@"; do
  F=$(realpath -e -- "$P" 2>/dev/null) || { echo "missing $P"; exit 1; }
  case "$F" in "$R"/?*) ;; *) echo "outside $P"; exit 1;; esac
  if [ -d "$F" ]; then echo "dir - $F"; elif [ -f "$F" ]; then echo "file $(stat -c %s "$F") $F"; else echo "notfile $P"; exit 1; fi
done
