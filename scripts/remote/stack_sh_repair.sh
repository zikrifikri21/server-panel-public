[ -f "$S" ] || { echo "stack.sh tidak ada di $S — pakai tombol Perbarui untuk mengunggahnya."; exit 1; }
n=$(tr -cd '\r' < "$S" | wc -c); if [ "$n" -gt 0 ]; then sed -i 's/\r$//' "$S"; echo "CRLF dihapus dari $n baris"; fi
[ -x "$S" ] || { chmod +x "$S" && echo "chmod +x $S"; }
if ! command -v stack.sh >/dev/null; then
  dir=$(dirname "$S")
  grep -qF "$dir" "$HOME/.bashrc" 2>/dev/null || { printf '\nexport PATH="%s:$PATH"\n' "$dir" >> "$HOME/.bashrc"; echo "PATH ditambahkan ke ~/.bashrc: $dir"; }
fi
if bash -n "$S"; then echo "sintaks OK — stack.sh siap dipakai"; else echo "sintaks masih error (lihat di atas) — perbarui dari stack.sh lokal"; exit 1; fi
