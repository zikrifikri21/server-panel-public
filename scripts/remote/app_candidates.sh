cd "$D" || exit 1
listed=$(grep -vE '^[[:space:]]*(#|$)' apps.list 2>/dev/null | awk '{print $1}')
echo "@@suffix"; grep -vE '^[[:space:]]*(#|$)' apps.list 2>/dev/null | awk '{print $3}' | cut -d, -f1 | grep '\.' | head -1 | cut -d. -f2-
echo "@@apps"
for d in */; do
  d=${d%/}
  case "$d" in docker|node_modules|vendor|backups) continue;; esac
  printf '%s\n' "$listed" | grep -qxF "$d" && continue
  v=""; static=""
  # stack.sh's own detection; an older stack.sh without `type` prints its help -> unknown
  t=$("$S" type "$d" 2>/dev/null | head -1)
  case "$t" in ""|*[!a-z0-9]*) t=unknown;; esac
  case "$t" in ci2|ci3) v=$(grep -oE "define\('CI_VERSION', *'[^']+'" "$d/system/core/CodeIgniter.php" | grep -oE '[0-9][0-9.]*' | head -1);; esac
  if [ "$t" = ci3 ]; then
    static=$( {
      for s in "$d"/*/; do
        s=${s%/}; case "${s##*/}" in application|system|vendor|node_modules|user_guide|tests|logs|cache) continue;; esac
        # nginx serves static folders as plain files: one with .php in it would leak source (DB passwords)
        find "$s" -maxdepth 3 -name '*.php' -print -quit | grep -q . && continue
        find "$s" -maxdepth 3 -type f \( -iname '*.css' -o -iname '*.js' -o -iname '*.png' -o -iname '*.jp*g' -o -iname '*.gif' \
          -o -iname '*.svg' -o -iname '*.webp' -o -iname '*.ico' -o -iname '*.woff*' -o -iname '*.ttf' \) -print -quit | grep -q . && echo "$s"
      done
      find "$d/application" -type d -name assets -prune 2>/dev/null
    } | sed "s|^$d/||" | sort -u | paste -sd, - )
  fi
  printf '%s\t%s\t%s\t%s\n' "$d" "$t" "$v" "$static"
done
