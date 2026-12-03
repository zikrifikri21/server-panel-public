command -v crontab >/dev/null || { echo "crontab belum terpasang di server"; exit 2; }
cd "$D" || exit 1
tag=" # panel-backup:$A"
rest=$(crontab -l 2>/dev/null | grep -vE -- "$tag\$" | grep -v '^$')
if [ "$ON" = 1 ]; then
  mkdir -p .panel
  extra=""; [ -n "$R" ] && extra=" && rclone copy backups $(printf %q "$R") --max-age 48h >>.panel/backup.log 2>&1"
  line="0 2 * * * cd $(printf %q "$D") && $(printf %q "$S") backup $A >>.panel/backup.log 2>&1$extra; find backups -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +$tag"
  { [ -z "$rest" ] || printf '%s\n' "$rest"; echo "$line"; } | crontab - || exit 1
elif [ "$ON" = 0 ]; then
  { [ -z "$rest" ] || printf '%s\n' "$rest"; } | crontab - || exit 1
fi
crontab -l 2>/dev/null | grep -qE -- "$tag\$" && echo ON || echo OFF
