#!/usr/bin/env bash
set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEB_DIR="${DEB_DIR:-$SERVER_DIR/.deb-cache}"
DEEPIN_WINE8_URL="${DEEPIN_WINE8_URL:-https://d.spark-app.store/amd64-store/depends/deepin-wine8/deepin-wine8-stable_8.16deepin41_spark1_amd64.deb}"
SPARK_QUARK_URL="${SPARK_QUARK_URL:-https://d.spark-app.store/store/network/cn.quarkclouddrive.spark/cn.quarkclouddrive.spark_3.2.6spark4_all.deb}"
# The spark store throttles each connection hard (~45-180 KB/s from cloud CI),
# so a single-stream curl can take 30+ minutes for the ~190 MiB of packages.
# Split the transfer across connections instead. Override with DEB_DOWNLOAD_CONNECTIONS.
CONNECTIONS="${DEB_DOWNLOAD_CONNECTIONS:-16}"

mkdir -p "$DEB_DIR"

content_length() {
  curl -fsSI --connect-timeout 10 --max-time 30 "$1" 2>/dev/null \
    | awk 'tolower($1)=="content-length:"{gsub(/[^0-9]/,"",$2); print $2; exit}' || true
}

# A .deb is an `ar` archive that always carries a `debian-binary` member.
deb_is_valid() {
  command -v ar >/dev/null 2>&1 || return 1
  ar t "$1" 2>/dev/null | grep -qx 'debian-binary'
}

download_deb() {
  local url="$1" dest="$2" name expected_size part
  name="$(basename "$dest")"
  part="$dest.part"
  expected_size="$(content_length "$url")"

  # Reuse a cache entry only when it is provably complete; never trust a
  # truncated file just because the size probe failed.
  if [ -s "$dest" ] && { { [ -n "$expected_size" ] && [ "$(stat -c%s "$dest")" = "$expected_size" ]; } || { [ -z "$expected_size" ] && deb_is_valid "$dest"; }; }; then
    echo "Using cached $name"
    return 0
  fi

  echo "Downloading $name${expected_size:+ ($expected_size bytes)}"
  rm -f "$dest"
  if command -v aria2c >/dev/null 2>&1; then
    # --continue lets a partial `.part` resume across retries/runs; the control
    # file lives next to it so interrupted downloads are not thrown away.
    aria2c -x"$CONNECTIONS" -s"$CONNECTIONS" -k1M \
      --continue=true --max-tries=5 --retry-wait=2 \
      --connect-timeout=15 --timeout=120 \
      --file-allocation=none --auto-file-renaming=false --allow-overwrite=true \
      --console-log-level=warn --summary-interval=0 \
      -d "$(dirname "$dest")" -o "$(basename "$part")" "$url"
    mv -f "$part" "$dest"
  else
    curl -fL --retry 5 --retry-delay 2 --retry-all-errors \
      --connect-timeout 15 --speed-limit 1024 --speed-time 60 \
      -C - "$url" -o "$part"
    mv -f "$part" "$dest"
  fi

  if [ -n "$expected_size" ] && [ "$(stat -c%s "$dest")" != "$expected_size" ]; then
    echo "Size mismatch for $name: expected $expected_size, got $(stat -c%s "$dest")" >&2
    return 1
  fi
  if ! deb_is_valid "$dest"; then
    echo "Downloaded $name is not a valid .deb archive" >&2
    return 1
  fi
  echo "Saved $name ($(stat -c%s "$dest") bytes)"
}

download_deb "$DEEPIN_WINE8_URL" "$DEB_DIR/deepin-wine8.deb"
download_deb "$SPARK_QUARK_URL" "$DEB_DIR/quark-spark.deb"

echo "Spark deb dependencies ready in $DEB_DIR"
