#!/bin/sh
# Notarizes a macOS engine directory that package-engine.sh signed with a Developer ID: submits it to
# Apple's notary service as a zip with rcodesign (RCODESIGN, else PATH), on Linux or macOS alike, and
# waits for the verdict; rcodesign prints the service's log when it refuses. Loose executables and
# libraries hold no stapled ticket; Gatekeeper fetches theirs from Apple.
# Usage: APPLE_API_KEY_ID=ID APPLE_API_ISSUER_ID=ISSUER notarize-engine.sh ENGINE_DIR KEY_P8
#   (KEY_P8 is the App Store Connect API key file of that ID and issuer)
set -e
engine=$1
key=$2
if [ ! -d "$engine" ] || [ ! -f "$key" ] || [ -z "${APPLE_API_KEY_ID:-}" ] || [ -z "${APPLE_API_ISSUER_ID:-}" ]; then
	echo "usage: APPLE_API_KEY_ID=ID APPLE_API_ISSUER_ID=ISSUER $0 ENGINE_DIR KEY_P8" >&2
	exit 2
fi
rcodesign=${RCODESIGN:-rcodesign}
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
(cd "$(dirname "$engine")" && zip -qry -X "$stage/abkit.zip" "$(basename "$engine")")
"$rcodesign" encode-app-store-connect-api-key -o "$stage/key.json" "$APPLE_API_ISSUER_ID" "$APPLE_API_KEY_ID" "$key" >/dev/null
# Apple's notary requests time out now and then while the submission carries on, so a failed
# submission is retried.
for attempt in 1 2 3; do
	if "$rcodesign" notary-submit --api-key-file "$stage/key.json" --max-wait-seconds 2700 "$stage/abkit.zip"; then
		echo "notarized: $engine"
		exit 0
	fi
	echo "notarize-engine: attempt $attempt failed" >&2
	sleep 30
done
exit 1
