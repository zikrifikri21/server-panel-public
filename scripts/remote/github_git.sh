export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
github_hint() {
  local keys who k
  keys=$(ls ~/.ssh/id_ed25519.pub ~/.ssh/id_rsa.pub ~/.ssh/id_ecdsa.pub 2>/dev/null)
  if [ -z "$keys" ]; then
    echo "User $(id -un) di server ini belum punya SSH key. Buat (Terminal, sebagai $(id -un)):"
    echo "  ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C $(id -un)@$(hostname)"
    echo "  cat ~/.ssh/id_ed25519.pub"
    echo "lalu daftarkan isinya di GitHub: https://github.com/settings/keys (semua repo) atau repo > Settings > Deploy keys (satu repo)."
    return
  fi
  who=$($GIT_SSH_COMMAND -T git@github.com 2>&1 | sed -n 's/^Hi \([^!]*\)!.*/\1/p')
  case "$who" in
    */*) echo "SSH key server ini terdaftar di GitHub sebagai DEPLOY KEY repo $who: hanya berlaku untuk repo itu, repo lain dijawab \"Repository not found\"."
         echo "Agar berlaku untuk semua repo: hapus di https://github.com/$who/settings/keys lalu tambahkan key yang sama di https://github.com/settings/keys"
         echo "(satu key tidak bisa dipakai di dua tempat), atau tambahkan key ini sebagai deploy key di repo yang mau diambil.";;
    "")  echo "SSH key user $(id -un) belum diterima GitHub. Daftarkan di https://github.com/settings/keys (semua repo) atau repo > Settings > Deploy keys:";;
    *)   echo "GitHub menerima key server ini sebagai akun $who, tapi akun itu tidak punya akses ke repo ini (atau URL repo salah).";;
  esac
  for k in $keys; do echo "  $k"; cat "$k"; done
}
