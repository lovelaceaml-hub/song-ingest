#!/bin/bash
# link-now.sh — one-time (re-runnable) interactive linking of this Mac to the
# user's own Signal account as a secondary device, via signal-cli.
#
# What it does:
#   1. Runs `signal-cli link -n "LV Song Bot"` with the toolchain JAVA_HOME.
#   2. Captures the sgnl://linkdevice... URI signal-cli prints to stdout.
#   3. Renders that URI as a QR code PNG (venv `qrcode` lib) + a minimal HTML
#      page that displays it, at ~/tools/song-ingest/setup/link-qr.html.
#   4. Opens the HTML page with `open` so the user can scan it from
#      Signal > Settings > Linked Devices > Link New Device.
#   5. Blocks (signal-cli link blocks until the phone confirms, or fails/
#      times out). On success, prints the linked account (phone number).
#
# Re-runnable: safe to run again if the QR expires or linking fails; each run
# regenerates the QR page and starts a fresh link attempt.
#
# NOTE: does not run automatically as part of this setup pass. It is meant to
# be invoked manually by the user when they are ready to scan.

set -uo pipefail

TOOLS_DIR="$HOME/tools"
export JAVA_HOME="$TOOLS_DIR/jdk/Contents/Home"
SIGNAL_CLI="$TOOLS_DIR/signal-cli/bin/signal-cli"
VENV_PY="$TOOLS_DIR/song-ingest/venv/bin/python3"
SETUP_DIR="$TOOLS_DIR/song-ingest/setup"
QR_PNG="$SETUP_DIR/link-qr.png"
QR_HTML="$SETUP_DIR/link-qr.html"
DEVICE_NAME="LV Song Bot"

if [ ! -x "$SIGNAL_CLI" ]; then
    echo "error: signal-cli not found at $SIGNAL_CLI" >&2
    exit 1
fi
if [ ! -x "$VENV_PY" ]; then
    echo "error: venv python not found at $VENV_PY" >&2
    exit 1
fi

mkdir -p "$SETUP_DIR"
rm -f "$QR_HTML.generated"

echo "Starting signal-cli link (device name: \"$DEVICE_NAME\")..."
echo "Waiting for linking URI..."

# signal-cli link prints the sgnl://linkdevice?... URI on one of the first
# lines, then blocks until the phone scans + confirms (or times out/fails).
# We stream its output, grab the URI as soon as we see it, generate the QR,
# and let the process keep running (blocking) so we still see success/failure.

FIFO=$(mktemp -u "${TMPDIR:-/tmp}/signal-link-fifo.XXXXXX")
mkfifo "$FIFO"

# Start signal-cli in the background, streaming its output through the fifo
# so we can watch for the sgnl:// URI line while still echoing everything to
# the user in real time.
"$SIGNAL_CLI" link -n "$DEVICE_NAME" > "$FIFO" 2>&1 &
SIGNAL_PID=$!

URI=""
LINK_LOG=$(mktemp "${TMPDIR:-/tmp}/signal-link-log.XXXXXX")

# Read line by line, echo everything, capture the sgnl:// URI once seen.
while IFS= read -r line; do
    echo "$line"
    echo "$line" >> "$LINK_LOG"
    if [ -z "$URI" ]; then
        case "$line" in
            *sgnl://linkdevice*)
                # Extract the URI token (strip any surrounding text).
                URI=$(echo "$line" | grep -o 'sgnl://linkdevice[^[:space:]]*')
                ;;
        esac
    fi
    if [ -n "$URI" ] && [ ! -f "$QR_HTML.generated" ]; then
        touch "$QR_HTML.generated"
        echo ""
        echo "Captured linking URI. Generating QR code..."
        "$VENV_PY" - "$URI" "$QR_PNG" "$QR_HTML" <<'PYEOF'
import sys
import qrcode

uri, png_path, html_path = sys.argv[1], sys.argv[2], sys.argv[3]

img = qrcode.make(uri)
img.save(png_path)

html = f"""<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Link Signal device — LV Song Bot</title>
<style>
  body {{ font-family: -apple-system, sans-serif; text-align: center;
         background: #111; color: #eee; padding: 40px; }}
  img {{ background: white; padding: 16px; border-radius: 12px; }}
  code {{ display: block; margin-top: 16px; word-break: break-all;
          max-width: 600px; margin-left: auto; margin-right: auto;
          font-size: 11px; color: #888; }}
  h1 {{ font-size: 20px; }}
</style>
</head>
<body>
<h1>Scan with Signal &rarr; Settings &rarr; Linked Devices &rarr; Link New Device</h1>
<img src="link-qr.png" alt="Signal link QR code">
<code>{uri}</code>
</body>
</html>
"""
with open(html_path, "w") as f:
    f.write(html)
print(f"QR written to {png_path}")
print(f"HTML written to {html_path}")
PYEOF
        echo "Opening QR page..."
        open "$QR_HTML"
    fi
done < "$FIFO"

wait "$SIGNAL_PID"
EXIT_CODE=$?

rm -f "$FIFO"

if [ $EXIT_CODE -eq 0 ]; then
    echo ""
    echo "Link succeeded. Determining linked account..."
    ACCOUNT=$("$SIGNAL_CLI" listAccounts 2>/dev/null | grep -o '+[0-9][0-9]*' | head -1)
    if [ -n "$ACCOUNT" ]; then
        echo "Linked account: $ACCOUNT"
    else
        echo "Linked, but could not auto-parse account number. Run:"
        echo "  JAVA_HOME=$JAVA_HOME $SIGNAL_CLI listAccounts"
    fi
    rm -f "$LINK_LOG" "$QR_HTML.generated"
    exit 0
else
    echo ""
    echo "Link failed or was not completed (exit $EXIT_CODE)." >&2
    echo "Full output saved to: $LINK_LOG" >&2
    rm -f "$QR_HTML.generated"
    exit $EXIT_CODE
fi
