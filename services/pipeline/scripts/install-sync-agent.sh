#!/bin/zsh
# Install a background job (macOS launchd) that, every 10 minutes while this Mac is awake, lines up karaoke versions
# the Stage asks about first, then popular ones (`sync-videos`). Finding the videos (`find-videos`) runs on GitHub
# Actions (.github/workflows/videos.yml), which also lines videos up when its YT_COOKIES secret is set; this is the
# alternative without cookies, since YouTube doesn't bot-check a home connection. See ../README.md. Uninstall with --uninstall.
#
# The Supabase service key comes from service.env (see ../README.md), else the logged-in Supabase CLI.
set -euo pipefail
LABEL=app.soundcheck.sync-videos
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DIR="$HOME/Library/Application Support/SoundCheck"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST" "$DIR/sync-videos.sh"
  echo "removed $LABEL"
  exit 0
fi

# launchd jobs can't read ~/Desktop, so the worker runs as an installed command, not from this folder
uv tool install --force --python 3.12 "$(cd "$(dirname "$0")/.." && pwd)" >/dev/null
mkdir -p "$DIR"
cat > "$DIR/sync-videos.sh" <<'EOF'
#!/bin/zsh
export PATH="/opt/homebrew/bin:$HOME/.local/bin:/usr/bin:/bin"
LOCK="$HOME/Library/Application Support/SoundCheck/sync-videos.lock"
if ! mkdir "$LOCK" 2>/dev/null; then           # a run is going, unless its process is gone (restart, sleep, kill)
  pid="$(cat "$LOCK/pid" 2>/dev/null)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && exit 0
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 0
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT
export SUPABASE_URL="https://ppmzqjrfcbemzzbwicrd.supabase.co"
# the key: service.env (readable only by you; background jobs can't reach the CLI's login), else the Supabase CLI
KEYFILE="$HOME/Library/Application Support/SoundCheck/service.env"
[ -f "$KEYFILE" ] && source "$KEYFILE"
[ -n "${SUPABASE_SECRET_KEY:-}" ] || export SUPABASE_SECRET_KEY="$(supabase projects api-keys --project-ref ppmzqjrfcbemzzbwicrd -o json 2>/dev/null \
  | python3 -c "import json,sys; print(next(k['api_key'] for k in json.load(sys.stdin) if k.get('name')=='service_role'))" 2>/dev/null)"
[ -n "$SUPABASE_SECRET_KEY" ] || { echo "$(date): no key: create $KEYFILE (see services/pipeline/README.md)"; exit 1; }
export SUPABASE_SECRET_KEY
echo "$(date): lining up karaoke versions"
karaoke-pipeline sync-videos --limit 90 2>&1 | grep --line-buffered -v '^\[download\]'
EOF
chmod 700 "$DIR/sync-videos.sh"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DIR/sync-videos.sh</string></array>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DIR/sync-videos.log</string>
  <key>StandardErrorPath</key><string>$DIR/sync-videos.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL: runs every 10 minutes; log at $DIR/sync-videos.log"
