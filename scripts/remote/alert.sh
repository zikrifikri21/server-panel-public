alert() {
  local m body sig
  notify "$*"
  [ -n "$P" ] || return 0
  m=$(printf '%s' "$*" | tr -d '\\"\n\r' | cut -c1-300)
  body="{\"message\":\"$m\"}"
  sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$K" | sed 's/^.* //')
  curl -fsS -m 10 -H 'Content-Type: application/json' -H "X-Panel-Signature: sha256=$sig" -d "$body" "$P" >/dev/null 2>&1 || true
}
