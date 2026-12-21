#!/usr/bin/env bash
# usage: bash recreate-app.sh [-f] [--prune] [input] [folder]
set -euo pipefail

FORCE=0
PRUNE=0
POS=()
for a in "$@"; do
  case "$a" in
    -f|--force) FORCE=1 ;;
    --prune) PRUNE=1 ;;
    *) POS+=("$a") ;;
  esac
done

INPUT="${POS[0]:-ALL_APP_CODE.txt}"
TARGET="${POS[1]:-.}"

if [ ! -f "$INPUT" ]; then
  echo "ERROR: input file not found: $INPUT" >&2
  exit 1
fi

mkdir -p "$TARGET"
TARGET="$(cd "$TARGET" && pwd)"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

awk -v target="$TARGET" -v force="$FORCE" -v logf="$LOG" '
function shq(s) { gsub(/\047/, "\047\\\047\047", s); return "\047" s "\047" }

function is_path(l,    base, n, parts) {
  if (l !~ /^\/[A-Za-z0-9_.@~+\-]/) return 0
  if (l ~ /^\/\//) return 0
  if (l ~ /^\/\*/) return 0
  if (l ~ /[ \t]/) return 0
  if (l !~ /^\/[A-Za-z0-9_.@~+\/\-]+$/) return 0
  n = split(l, parts, "/")
  base = parts[n]
  if (base == "") return 0
  if (base ~ /\./) return 1
  if (base == "Dockerfile" || base == "Makefile" || base == "LICENSE" || base == "Procfile") return 1
  return 0
}

function open_file(path,    full, dir) {
  if (cur != "") close(cur)
  removing = 0
  if (path == "/_REMOVED.txt") { removing = 1; cur = ""; skip = 1; return }
  full = target path
  dir = full
  sub(/\/[^\/]*$/, "", dir)
  system("mkdir -p " shq(dir))
  skip = 0
  if (!force) {
    if ((getline probe < full) >= 0) { close(full); skip = 1; skipped++ }
    else { close(full) }
  }
  cur = ""
  if (!skip) {
    cur = full
    printf "" > cur
    created++
    print path >> logf
  }
  curpath = path
}

BEGIN { stop = 0; held = 0; started = 0; cur = ""; created = 0; skipped = 0; curpath = ""; removing = 0; nrem = 0 }

{
  line = $0
  sub(/\r$/, "", line)

  if (line == "@@BINARY-SECTION") stop = 1
  if (stop) next

  if (line == "") {
    if (held && cur != "" && !skip) printf "\n" >> cur
    held = 1
    next
  }

  if ((!started || held) && is_path(line)) {
    started = 1
    held = 0
    open_file(line)
    next
  }

  if (!started) next
  if (removing) {
    held = 0
    if (is_path(line)) removed[nrem++] = line
    next
  }
  if (held) {
    if (cur != "" && !skip) printf "\n" >> cur
    held = 0
  }
  if (cur != "" && !skip) print line >> cur
}

END {
  if (cur != "") close(cur)
  printf "Written %d file(s), skipped %d existing file(s).\n", created, skipped
  if (skipped > 0) print "(use -f to overwrite existing files)"
  for (i = 0; i < nrem; i++) print removed[i] >> (logf ".removed")
}
' "$INPUT"

if grep -q '^@@BINARY-SECTION' "$INPUT"; then
  : > "$LOG.bin"
  awk -v target="$TARGET" -v force="$FORCE" -v logf="$LOG" '
  function shq(s) { gsub(/\047/, "\047\\\047\047", s); return "\047" s "\047" }
  /^@@BINARY-SECTION/ { on = 1; next }
  !on { next }
  /^@@END/ { if (out != "") close(out); out = ""; next }
  /^@@FILE / {
    if (out != "") close(out)
    p = substr($0, 8); sub(/\r$/, "", p)
    full = target p; dir = full; sub(/\/[^\/]*$/, "", dir)
    system("mkdir -p " shq(dir))
    out = ""
    if (!force && (getline probe < full) >= 0) { close(full); skipped++; next }
    close(full)
    out = full ".b64"; printf "" > out
    print full >> (logf ".bin"); print p >> logf; made++
    next
  }
  { sub(/\r$/, ""); if (out != "") print $0 >> out }
  END { if (out != "") close(out); printf "Written %d picture / document file(s)%s.\n", made, (skipped ? sprintf(", skipped %d existing (use -f to overwrite)", skipped) : "") }
  ' "$INPUT"
  while IFS= read -r f; do
    if base64 -d "$f.b64" > "$f" 2>/dev/null; then rm -f "$f.b64"; else echo "  could not decode $f" >&2; fi
  done < "$LOG.bin"
  rm -f "$LOG.bin"
fi

if [ -s "$LOG.removed" ]; then
  echo
  echo "These files are no longer part of the app:"
  while IFS= read -r r; do
    if [ -e "$TARGET$r" ]; then
      if [ "$PRUNE" = "1" ]; then rm -f "$TARGET$r" && echo "  deleted   $r"; else echo "  delete    $r"; fi
    fi
  done < "$LOG.removed"
  if [ "$PRUNE" != "1" ]; then echo "(run again with --prune to delete them, or delete them yourself)"; fi
fi
rm -f "$LOG.removed"

NEXT=()
grep -Eq '^/package(-lock)?\.json$' "$LOG" && NEXT+=("npm install              (package.json changed)")
grep -Eq '^/(frontend/|vite\.config\.ts|tsconfig\.ui\.json)' "$LOG" && NEXT+=("npm run build            (screens changed; npm start also builds)")
grep -Eq '^/backend/db/' "$LOG" && NEXT+=("database changes apply by themselves at the next start (migrations run on startup)")
grep -Eq '^/(backend|frontend|scripts|package\.json|tsconfig)' "$LOG" && NEXT+=("restart the app          (npm start)")
if [ "${#NEXT[@]}" -gt 0 ]; then
  echo
  echo "Next:"
  for n in "${NEXT[@]}"; do echo "  $n"; done
fi
echo "Target folder: $TARGET"
