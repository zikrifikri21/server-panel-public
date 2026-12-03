D=$(realpath -e -- "$P" 2>/dev/null) && [ -d "$D" ] || { echo "@@error"; echo "bukan folder: $P"; exit 1; }
case "$D/" in "$R"/*) ;; *) echo "@@error"; echo "di luar $R"; exit 1;; esac
cd -- "$D" || exit 1
MAX=20000
skip() { find . -mindepth 1 "$@" \( -name node_modules -o -name vendor -o -name .git -o -name __pycache__ -o -name .venv -o -name venv \
  -o -path ./proc -o -path ./sys -o -path ./dev -o -path ./run \) -prune -printf '%y\t%s\t%P\tP\n' -o -printf '%y\t%s\t%P\t%d\n' 2>/dev/null; }
echo "@@root"; pwd
all=$(skip | head -n $((MAX + 1)))
if [ "$(printf '%s\n' "$all" | wc -l)" -le $MAX ]; then echo "@@entries"; printf '%s\n' "$all"
else echo "@@partial"; echo 1; echo "@@entries"; skip -maxdepth 2 | head -n $MAX; fi
