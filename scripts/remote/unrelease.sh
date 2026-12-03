cd "$D" || exit 1
"$S" unrelease "$A" 2>&1; rc=$?
[ $rc != 0 ] || { command -v crontab >/dev/null && crontab -l 2>/dev/null | grep -vE -- " # panel-backup:$A\$" | crontab -; } || true
exit $rc
