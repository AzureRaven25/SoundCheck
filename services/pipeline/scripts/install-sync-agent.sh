#!/bin/zsh
# Install a background job (macOS launchd) that lines up karaoke videos the Stage asks about, every 10 minutes,
# while this Mac is awake: `karaoke-pipeline sync-videos` (see ../README.md). Uninstall with --uninstall.
#
# The Supabase service key is read from the logged-in Supabase CLI on each run and never written to disk.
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
mkdir "$LOCK" 2>/dev/null || exit 0          # a run is still going
trap 'rmdir "$LOCK"' EXIT
export SUPABASE_URL="https://ppmzqjrfcbemzzbwicrd.supabase.co"
# the key: service.env (readable only by you; background jobs can't reach the CLI's login), else the Supabase CLI
KEYFILE="$HOME/Library/Application Support/SoundCheck/service.env"
[ -f "$KEYFILE" ] && source "$KEYFILE"
[ -n "${SUPABASE_SECRET_KEY:-}" ] || export SUPABASE_SECRET_KEY="$(supabase projects api-keys --project-ref ppmzqjrfcbemzzbwicrd -o json 2>/dev/null \
  | python3 -c "import json,sys; print(next(k['api_key'] for k in json.load(sys.stdin) if k.get('name')=='service_role'))" 2>/dev/null)"
[ -n "$SUPABASE_SECRET_KEY" ] || { echo "$(date): no key: create $KEYFILE (see services/pipeline/README.md)"; exit 1; }
export SUPABASE_SECRET_KEY
echo "$(date): checking the queue"
karaoke-pipeline sync-videos --limit 40 2>&1 | grep -v '^\[download\]'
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
