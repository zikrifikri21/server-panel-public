fail=0
while [ $# -gt 0 ]; do
  if [ -e "$2" ] || [ -L "$2" ]; then rm -f -- "$1"; echo "sudah ada (tidak ditimpa): $2"; fail=1
  elif mv -n -- "$1" "$2"; then chmod 644 -- "$2"; echo "diunggah: $2"
  else rm -f -- "$1"; echo "gagal: $2"; fail=1; fi
  shift 2
done
exit $fail
