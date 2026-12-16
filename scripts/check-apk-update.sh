#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 ]]; then
    printf 'Usage: %s <android-build-tools-dir> <previous.apk> <update.apk>\n' "$0" >&2
    exit 2
fi

build_tools=$1
previous_apk=$2
update_apk=$3

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

package_info() {
    "$build_tools/aapt2" dump badging "$1" | awk -F "'" '/^package:/ { print $2, $4 }'
}

signer_digests() {
    "$build_tools/apksigner" verify --print-certs "$1" |
        awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ { print $NF }' | LC_ALL=C sort
}

previous_info=$(package_info "$previous_apk")
update_info=$(package_info "$update_apk")
read -r previous_id previous_code <<< "$previous_info"
read -r update_id update_code <<< "$update_info"
[[ -n "$previous_id" && -n "$update_id" && "$previous_code" =~ ^[0-9]+$ && "$update_code" =~ ^[0-9]+$ ]] ||
    fail 'Could not read the application IDs and version codes.'
[[ "$previous_id" == "$update_id" ]] || fail "Application ID changed from $previous_id to $update_id."

previous_signers=$(signer_digests "$previous_apk")
update_signers=$(signer_digests "$update_apk")
[[ -n "$previous_signers" && -n "$update_signers" ]] || fail 'Could not read the signing certificates.'
[[ "$previous_signers" == "$update_signers" ]] || fail 'The APKs have different signing certificates.'
(( update_code > previous_code )) || fail "The update must increase versionCode above $previous_code (found $update_code)."

printf '%s can update from versionCode %s to %s with the same signing certificate.\n' \
    "$update_id" "$previous_code" "$update_code"
