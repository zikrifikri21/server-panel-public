cd "$D" || exit 1
mkdir -p .panel/logs; find .panel/logs -type f -mtime +30 -delete 2>/dev/null   # deploy logs are kept 30 days
L="$(date +%s)-${A:-all}.log"
"$S" deploy ${A:+"$A"} 2>&1 | tee ".panel/logs/$L"; rc=${PIPESTATUS[0]}
[ $rc = 0 ] || notify "deploy ${A:-semua app} GAGAL di $(hostname) (exit $rc)"
# deployed commit + history per git app: the Deploy button turns yellow when a pull brings newer commits
if [ $rc = 0 ] && command -v git >/dev/null; then
  for a in ${A:-$(grep -vE '^[[:space:]]*(#|$)' apps.list | awk '{print $1}')}; do record_deploy "$a" "$L"; done
fi
exit $rc
