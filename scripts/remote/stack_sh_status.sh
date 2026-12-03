echo @@path; echo "$S"
echo @@exists; [ -f "$S" ] && echo yes
echo @@executable; [ -x "$S" ] && echo yes
echo @@crlf; [ -f "$S" ] && tr -cd '\r' < "$S" | wc -c
echo @@syntax; [ -f "$S" ] && { bash -n "$S" 2>&1 && echo ok; }
echo @@inpath; { command -v stack.sh || grep -qF "$(dirname "$S")" "$HOME/.bashrc"; } >/dev/null 2>&1 && echo yes
echo @@sha; [ -f "$S" ] && kit_sha
echo @@templates; ls "$(dirname "$S")/templates" 2>/dev/null | wc -l
