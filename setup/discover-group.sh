#!/bin/bash
# discover-group.sh — list all Signal groups visible to the linked account,
# and highlight the one named "LV Worship Volunteers" with its base64 group
# id (needed later, manually, for config.json's "groupId" field).
#
# Usage:
#   discover-group.sh [account]
#
# If [account] is omitted, auto-detects via `signal-cli listAccounts` (uses
# the first/only registered account; errors if none or ambiguous).

set -uo pipefail

TOOLS_DIR="$HOME/tools"
export JAVA_HOME="$TOOLS_DIR/jdk/Contents/Home"
SIGNAL_CLI="$TOOLS_DIR/signal-cli/bin/signal-cli"
TARGET_GROUP_NAME="LV Worship Volunteers"

if [ ! -x "$SIGNAL_CLI" ]; then
    echo "error: signal-cli not found at $SIGNAL_CLI" >&2
    exit 1
fi

ACCOUNT="${1:-}"

if [ -z "$ACCOUNT" ]; then
    echo "No account given, auto-detecting via listAccounts..."
    ACCOUNTS_OUT=$("$SIGNAL_CLI" listAccounts 2>&1)
    # Plain-text listAccounts output lines look like:
    #   Number: +1XXXXXXXXXX Registered: true ...
    # Fall back to grabbing any +<digits> token.
    # (Portable form: macOS ships bash 3.2, which has no `mapfile`.)
    ACCOUNT_NUMBERS_STR=$(echo "$ACCOUNTS_OUT" | grep -o '+[0-9][0-9]*' | sort -u)
    ACCOUNT_COUNT=0
    if [ -n "$ACCOUNT_NUMBERS_STR" ]; then
        ACCOUNT_COUNT=$(echo "$ACCOUNT_NUMBERS_STR" | wc -l | tr -d ' ')
    fi

    if [ "$ACCOUNT_COUNT" -eq 0 ]; then
        echo "error: no linked/registered accounts found. Run link-now.sh first." >&2
        echo "--- listAccounts output ---" >&2
        echo "$ACCOUNTS_OUT" >&2
        exit 2
    elif [ "$ACCOUNT_COUNT" -gt 1 ]; then
        echo "error: multiple accounts found, please specify one explicitly:" >&2
        echo "$ACCOUNT_NUMBERS_STR" | sed 's/^/  /' >&2
        exit 2
    else
        ACCOUNT="$ACCOUNT_NUMBERS_STR"
        echo "Auto-detected account: $ACCOUNT"
    fi
fi

echo ""
echo "Listing groups for account $ACCOUNT ..."
echo "=========================================="

GROUPS_OUT=$("$SIGNAL_CLI" -a "$ACCOUNT" listGroups -d 2>&1)
EXIT_CODE=$?

if [ $EXIT_CODE -ne 0 ]; then
    echo "error: listGroups failed (exit $EXIT_CODE):" >&2
    echo "$GROUPS_OUT" >&2
    exit $EXIT_CODE
fi

echo "$GROUPS_OUT"
echo "=========================================="
echo ""

# Plain-text listGroups -d output has lines like:
#   Id: <base64-group-id> Name: <group name> ...
# We print the raw block above (so nothing is lost/misparsed), then try to
# highlight the target group by scanning for its name.
MATCH_LINE=$(echo "$GROUPS_OUT" | grep -i "Name: $TARGET_GROUP_NAME" || true)

if [ -z "$MATCH_LINE" ]; then
    # Looser match in case of extra whitespace/casing/quotes.
    MATCH_LINE=$(echo "$GROUPS_OUT" | grep -i "$TARGET_GROUP_NAME" || true)
fi

if [ -n "$MATCH_LINE" ]; then
    echo ">>> MATCH FOUND for \"$TARGET_GROUP_NAME\":"
    echo ">>> $MATCH_LINE"
    GROUP_ID=$(echo "$MATCH_LINE" | grep -o 'Id: [^ ]*' | sed 's/Id: //')
    if [ -n "$GROUP_ID" ]; then
        echo ">>> Group ID (base64): $GROUP_ID"
        echo ">>>"
        echo ">>> Copy this into song-ingest/config.json as \"groupId\"."
    else
        echo ">>> Could not auto-parse the Id field from the matched line above."
        echo ">>> Copy the group id manually from the raw listing above."
    fi
else
    echo ">>> No group named \"$TARGET_GROUP_NAME\" found."
    echo ">>> Check the raw listing above for the correct name/id, or verify"
    echo ">>> this Signal account is a member of that group."
fi
