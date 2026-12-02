#!/usr/bin/env bash
# One authority for the Muffin-owned bubblewrap: the version, the sha256 of
# the upstream release tarball, how to verify it, how to build it, and how to
# recognise a verified binary. CI and install.sh call this file; neither keeps
# its own copy of the pin.
#
# Usage:
#   bubblewrap.sh version
#   bubblewrap.sh sha256
#   bubblewrap.sh verify <bwrap-binary>
#   bubblewrap.sh build <destdir> [prefix]      # default prefix /usr/local
#
# `build` places the binary at <destdir><prefix>/bin/bwrap and fails unless the
# installed binary reports exactly the pinned upstream version.
set -euo pipefail

# Bubblewrap is the Linux containment primitive; macOS uses Seatbelt. Exit 3
# means "not applicable here", so a caller on Darwin can fail open on purpose.
if [ "$(uname -s)" != Linux ]; then
  echo 'bubblewrap.sh: bubblewrap is Linux-only (macOS uses seatbelt)' >&2
  exit 3
fi

readonly BWRAP_VERSION='0.13.0'
readonly BWRAP_SHA256='4734237473c0e5d695e4e9034a34e43b2dbf5164655bd13fa59ae376b2b7a765'
readonly BWRAP_ARCHIVE="bubblewrap-${BWRAP_VERSION}.tar.xz"
readonly BWRAP_URL="https://github.com/containers/bubblewrap/releases/download/v${BWRAP_VERSION}/${BWRAP_ARCHIVE}"

# The cleanup trap must not reference a function-local: with `set -u` an EXIT
# trap that outlives the function is an unbound-variable failure *after* a
# successful build (found by the CI install job).
BWRAP_TMPDIR=''
trap 'rm -rf -- "${BWRAP_TMPDIR:-}"' EXIT

# The download is the one network step of the build. A hosted runner or a user's
# network can answer 5xx or reset the connection for a moment (CI saw HTTP 500
# from the release host and failed a required check with no code change), so
# the fetch retries with backoff: `--retry` already covers HTTP 408/429/500/
# 502/503/504 and timeouts (curl man page, `--retry`), `--retry-all-errors`
# and `--retry-connrefused` cover resets and refusals. The sha256 below is the
# integrity check, so retrying never weakens it: a wrong archive is still fatal,
# after the same bounded number of attempts (`BWRAP_RETRY_SLEEP` scales the
# pause between attempts; the tests set it to 0).
bwrap_fetch_verified() { # <workdir> -> archive path on stdout
  local workdir="$1" archive attempt
  archive="$workdir/$BWRAP_ARCHIVE"
  for attempt in 1 2 3; do
    if curl --fail --location --silent --show-error \
      --retry 5 --retry-delay 3 --retry-connrefused --retry-all-errors \
      --connect-timeout 20 --max-time 180 \
      "$BWRAP_URL" --output "$archive" &&
      printf '%s  %s\n' "$BWRAP_SHA256" "$archive" | sha256sum --check --status; then
      printf '%s\n' "$archive"
      return 0
    fi
    echo "bubblewrap.sh: download or checksum failed (attempt $attempt of 3)" >&2
    rm -f -- "$archive"
    [ "$attempt" -lt 3 ] && sleep $((attempt * ${BWRAP_RETRY_SLEEP:-5}))
  done
  echo "bubblewrap.sh: could not fetch a verified ${BWRAP_ARCHIVE}" >&2
  return 1
}

bwrap_verify_binary() { # <binary>
  local bin="$1"
  [ -x "$bin" ] || return 1
  [ "$("$bin" --version 2>/dev/null || true)" = "bubblewrap $BWRAP_VERSION" ]
}

bwrap_build() { # <destdir> [prefix]
  local destdir="$1" prefix="${2:-/usr/local}" archive
  BWRAP_TMPDIR="$(mktemp -d)"
  archive="$(bwrap_fetch_verified "$BWRAP_TMPDIR")"
  tar -xJf "$archive" -C "$BWRAP_TMPDIR"
  meson setup "$BWRAP_TMPDIR/build" "$BWRAP_TMPDIR/bubblewrap-$BWRAP_VERSION" \
    --prefix="$prefix" --buildtype=release >/dev/null
  ninja -C "$BWRAP_TMPDIR/build" >/dev/null
  DESTDIR="$destdir" ninja -C "$BWRAP_TMPDIR/build" install >/dev/null
  bwrap_verify_binary "$destdir$prefix/bin/bwrap" || {
    echo "bubblewrap.sh: the installed binary is not bubblewrap ${BWRAP_VERSION}" >&2
    return 1
  }
}

main() {
  case "${1:-}" in
    version) printf '%s\n' "$BWRAP_VERSION" ;;
    sha256) printf '%s\n' "$BWRAP_SHA256" ;;
    verify) shift; bwrap_verify_binary "${1:?usage: bubblewrap.sh verify <binary>}" ;;
    build) shift; bwrap_build "${1:?usage: bubblewrap.sh build <destdir> [prefix]}" "${2:-/usr/local}" ;;
    *)
      echo 'usage: bubblewrap.sh version|sha256|verify <binary>|build <destdir> [prefix]' >&2
      exit 2
      ;;
  esac
}

main "$@"
