#!/bin/bash
# Pack the fused MatePad 11 (DBY-W09) GNOME rootfs into a flashable ext4
# image and the release trio:
#   <prefix>.img.size         uncompressed byte count (installer progress)
#   <prefix>.img.xz           compressed ext4 image (svesnav installer format)
#   <prefix>.img.xz.sha256    sha256sum, basename only
#
# Usage (as root):
#   sudo [G=work/gnome] [OUT=out] [PREFIX=matepad11-gnome-fusion] \
#        [HEADROOM_MIB=2048] [XZ_LEVEL=6] [KEEP_IMG=0] bash ./pack-image.sh
#
# The image is built with the same ext4 feature flags as the published
# release (^orphan_file,^metadata_csum_seed): HarmonyOS's 4.19 kernel must be
# able to mount it. HEADROOM_MIB free space is kept for the installer, which
# copies the tablet's device files in and later grows the filesystem.
set -euo pipefail

cd "$(dirname "$0")"

G="${G:-work/gnome}"
OUT="${OUT:-out}"
PREFIX="${PREFIX:-matepad11-gnome-fusion}"
HEADROOM_MIB="${HEADROOM_MIB:-2048}"
XZ_LEVEL="${XZ_LEVEL:-6}"
KEEP_IMG="${KEEP_IMG:-0}"

# --- checks ------------------------------------------------------------------
[ "$(id -u)" -eq 0 ] || { echo "ERROR: must run as root (e.g. sudo bash ./pack-image.sh)" >&2; exit 1; }

for tool in mkfs.ext4 xz sha256sum truncate du stat; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "ERROR: required tool not found: $tool (install e2fsprogs, xz-utils, coreutils)" >&2
    exit 1
  }
done

case "$HEADROOM_MIB" in
  ''|*[!0-9]*) echo "ERROR: HEADROOM_MIB must be a non-negative integer (MiB)" >&2; exit 1 ;;
esac
case "$XZ_LEVEL" in
  [0-9]) ;;
  *) echo "ERROR: XZ_LEVEL must be a single digit 0-9" >&2; exit 1 ;;
esac

[ -d "$G" ] || { echo "ERROR: rootfs directory not found: $G (run build-fusion.sh first)" >&2; exit 1; }
[ -f "$G/etc/fstab" ] || {
  echo "ERROR: $G/etc/fstab not found; $G does not look like a Linux rootfs (run build-fusion.sh first)" >&2
  exit 1
}

mkdir -p "$OUT"

IMG="$OUT/${PREFIX}.img"
XZ_FILE="${IMG}.xz"
SHA_FILE="${XZ_FILE}.sha256"
SIZE_FILE="${IMG}.size"

# --- capability summary (log only) -------------------------------------------
if command -v getcap >/dev/null 2>&1; then
  echo "== file capabilities under $G =="
  getcap -r "$G" 2>/dev/null | LC_ALL=C sort || true
else
  echo "NOTE: getcap not found (install libcap2-bin); capability summary skipped"
fi

# --- image size: used bytes + headroom, rounded up to 64 MiB ----------------
used_bytes=$(du -s -B1 "$G" | awk '{print $1}')
headroom_bytes=$(( HEADROOM_MIB * 1024 * 1024 ))
align_bytes=$(( 64 * 1024 * 1024 ))
image_bytes=$(( (used_bytes + headroom_bytes + align_bytes - 1) / align_bytes * align_bytes ))

echo "rootfs used bytes:   $used_bytes"
echo "headroom:            $headroom_bytes bytes (${HEADROOM_MIB} MiB)"
echo "target image bytes:  $image_bytes (64 MiB aligned)"
df -h "$OUT" "$G" || true

# --- create and populate the ext4 image --------------------------------------
rm -f "$IMG"
truncate -s "$image_bytes" "$IMG"
mkfs.ext4 -q -F -L LINUX70ROOT -O ^orphan_file,^metadata_csum_seed \
  -E root_owner=0:0 -d "$G" "$IMG"

# --- release trio ------------------------------------------------------------
stat -c %s "$IMG" > "$SIZE_FILE"

echo "compressing $IMG -> $XZ_FILE (xz -T0 -${XZ_LEVEL}) ..."
xz -T0 "-${XZ_LEVEL}" -c "$IMG" > "$XZ_FILE"

(
  cd "$OUT"
  sha256sum "${PREFIX}.img.xz" > "${PREFIX}.img.xz.sha256"
  sha256sum -c "${PREFIX}.img.xz.sha256"
)

if [ "$KEEP_IMG" != "1" ]; then
  rm -f "$IMG"
  echo "removed uncompressed $IMG (set KEEP_IMG=1 to keep it)"
fi

echo "== packed =="
ls -l "$XZ_FILE" "$SHA_FILE" "$SIZE_FILE"
cat "$SHA_FILE"
echo "PACK_IMAGE_READY"
