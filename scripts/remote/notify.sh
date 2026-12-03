notify() {
  local m
  [ -n "$N" ] || return 0
  m=$(printf '%s' "$*" | tr -d '\\"\n\r' | cut -c1-500)
  curl -fsS -m 10 -H 'Content-Type: application/json' -d "{\"content\":\"$m\",\"text\":\"$m\"}" "$N" >/dev/null 2>&1 || true
}
