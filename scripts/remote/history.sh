cd "$D" || exit 1
tail -n 30 ".panel/history/$A" 2>/dev/null | awk '{ a[NR] = $0 } END { for (i = NR; i > 0; i--) print a[i] }' | while read -r t c l; do
  printf '%s %s %s %s\n' "$t" "$c" "${l:--}" "$(git -c safe.directory='*' -C "$A" log -1 --format=%s "$c" 2>/dev/null | head -c 100)"
done
