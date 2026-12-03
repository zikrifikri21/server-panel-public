cd "$D" || exit 1
grep -qE " $C( |\$)" ".panel/history/$A" 2>/dev/null || { echo "commit $C tidak ada di riwayat deploy $A"; exit 1; }
g() { git -c safe.directory='*' -C "$A" "$@"; }
[ -z "$(g status --porcelain --untracked-files=no)" ] || { echo "ada perubahan yang belum di-commit di $A, rollback dibatalkan:"; g status --short --untracked-files=no | head -20; exit 1; }
echo "rollback $A: $(g rev-parse --short HEAD) -> $(g log -1 --format='%h %s' "$C")"
g reset --hard "$C" 2>&1 || exit 1
mkdir -p .panel/logs; L="$(date +%s)-$A.log"
"$S" deploy "$A" 2>&1 | tee ".panel/logs/$L"; rc=${PIPESTATUS[0]}
if [ $rc = 0 ]; then record_deploy "$A" "$L"; else notify "rollback $A GAGAL di $(hostname) (exit $rc)"; fi
exit $rc
