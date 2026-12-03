# Server health for the panel dashboard (run as `bash -s -- <samples> <seconds>`): one JSON line per sample on stdout.
# The first line is {"static": ...} (OS, CPU, logged-in sessions), then {"sample": ...} every <seconds>; <samples> = 0 runs
# until the connection closes (terminal-server), 1 answers one HTTP request (ServerController::health).
export LC_ALL=C # top / ps print 1.5, not 1,5
n=${1:-1}
iv=${2:-2}

esc() { # $1 as JSON string contents
  local s=${1//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "${s//[$'\t\r\n']/ }"
}
list() { # stdin lines -> "a","b"
  local first=1 line
  while IFS= read -r line; do
    [ $first = 1 ] || printf ','
    first=0
    printf '"%s"' "$(esc "$line")"
  done
}

os=$( . /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-$(uname -s)}")
cpu_model=$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed 's/^ *//')
cores=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)
read -r up _ < /proc/uptime
printf '{"static":{"os":"%s","kernel":"%s","hostname":"%s","cpu_model":"%s","cores":%d,"boot":%d,"docker":"%s","sessions":[%s]}}\n' \
  "$(esc "$os")" "$(esc "$(uname -r)")" "$(esc "$(hostname)")" "$(esc "$cpu_model")" "${cores:-1}" "$(( $(date +%s) - ${up%.*} ))" \
  "$(esc "$(docker --version 2>/dev/null)")" "$(who 2>/dev/null | head -8 | list)"

read_cpu() { local _ a b c d e f g h; read -r _ a b c d e f g h _ < /proc/stat; busy=$((a + b + c + f + g + h)); total=$((busy + d + e)); }
# physical interfaces only: veth / bridges would count container traffic twice
read_net() { read -r rx tx < <(awk 'NR > 2 { sub(/:/, " "); if ($1 !~ /^(lo|veth|br-|docker)/) { rx += $2; tx += $10 } } END { printf "%.0f %.0f\n", rx, tx }' /proc/net/dev); }

read_cpu; read_net
p_busy=$busy p_total=$total p_rx=$rx p_tx=$tx
[ "$n" = 1 ] && iv=1 # one sample: CPU and network still need two readings
i=0
while :; do
  # top's second frame: CPU per process over the last <seconds> (ps %cpu is the average since each process started);
  # its delay is the wait between samples
  if command -v top > /dev/null; then
    top_out=$(top -b -c -w 400 -n 2 -d "$iv" -o %CPU 2>/dev/null | awk '/^ *PID/ { f++; next } f == 2 && NF' | head -8)
  else
    top_out=; sleep "$iv"
  fi
  read_cpu; read_net
  cpu=0; [ $total -gt $p_total ] && cpu=$(( 1000 * (busy - p_busy) / (total - p_total) ))
  read -r l1 l5 l15 _ < /proc/loadavg
  read -r up _ < /proc/uptime
  mem=$(awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ { v[$1] = $2 * 1024 } END { printf "\"mem_total\":%.0f,\"mem_available\":%.0f,\"swap_total\":%.0f,\"swap_free\":%.0f", v["MemTotal:"], v["MemAvailable:"], v["SwapTotal:"], v["SwapFree:"] }' /proc/meminfo)
  disks=$(df -P -B1 -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null | awk 'NR > 1 && !seen[$6]++ { printf "%s{\"mount\":\"%s\",\"size\":%.0f,\"used\":%.0f}", (k++ ? "," : ""), $6, $2, $3 }')
  procs=$(printf '%s\n' "$top_out" | while read -r pid user _ _ _ _ _ _ pc pm _ args; do
    [ -n "$pid" ] || continue
    printf '%s{"pid":%d,"user":"%s","cpu":%s,"mem":%s,"cmd":"%s"}' "${sep:-}" "$pid" "$(esc "$user")" "$pc" "$pm" "$(esc "${args:0:160}")"; sep=,
  done)
  # docker stats takes 1-2 s: refreshed every 5th sample (and on the first), the rest reuse it. "name cpu% mem%"
  [ $((i % 5)) = 0 ] && stats=$(docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemPerc}}' 2>/dev/null | tr -d '%')
  containers=$(docker ps -a --format '{{.Names}}\t{{.State}}\t{{.Status}}' 2>/dev/null | while IFS=$'\t' read -r name state status; do
    read -r ccpu cmem < <(awk -v n="$name" '$1 == n { print $2 + 0, $3 + 0; exit }' <<< "$stats")
    printf '%s{"name":"%s","state":"%s","status":"%s","cpu":%s,"mem":%s}' "${sep:-}" "$(esc "$name")" "$(esc "$state")" "$(esc "$status")" "${ccpu:-0}" "${cmem:-0}"; sep=,
  done)
  printf '{"sample":{"t":%d,"cpu":%d,"load":[%s,%s,%s],%s,"rx":%d,"tx":%d,"uptime":%d,"disks":[%s],"procs":[%s],"containers":[%s]}}\n' \
    "$(date +%s)" "$cpu" "$l1" "$l5" "$l15" "$mem" "$(( (rx - p_rx) / iv ))" "$(( (tx - p_tx) / iv ))" "${up%.*}" "$disks" "$procs" "$containers"
  p_busy=$busy p_total=$total p_rx=$rx p_tx=$tx
  i=$((i + 1))
  [ "$n" -gt 0 ] && [ $i -ge "$n" ] && break
done
