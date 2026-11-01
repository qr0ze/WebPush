#!/usr/bin/env bash
# Drop-in ntfy replacement. Fire a push to every subscribed device.
#
#   ./send.sh "Title" "Body text" [click-url] [category]
#   echo "Body" | ./send.sh "Title"
#   echo "Body" | ./send.sh --source sub-hub --event-type claude.usage.reset.session \
#       --event-label "Claude · Session reset" "Title"
# Classification flags precede positional arguments; use -- for a literal
# title equal to a flag. Supply all three fields together.
#
# The optional legacy category remains wire-compatible with older senders.
# Hub silencing uses the explicit source/event-type fields, never a category.
#
# Reads the send token from data/config.json and posts to the loopback service
# (127.0.0.1:8093 by default; WEBPUSH_PORT overrides it).
set -euo pipefail
cd "$(dirname "$0")"

# Read credentials and construct the HTTP header inside one process. Neither
# shell tracing nor a child-process argument vector receives the sender token.
exec python3 -I ./send.py "$@"
