#!/bin/bash
# Fusion build: lreykawn GNOME rootfs + svesnav kernel/modules/boot bundle.
set -euo pipefail
cd "$(dirname "$0")"

# ---------------------------------------------------------------------------
# Configuration (defaults match the original build layout; override via env)
# ---------------------------------------------------------------------------
G="${G:-work/gnome}"
BUNDLE_DIR="${BUNDLE_DIR:-work/bundle}"
KUBUNTU_IMG="${KUBUNTU_IMG:-dl/kubuntu.img}"
NEW_KVER="${NEW_KVER:-7.0.14-dby-w09}"

# Upstream svesnav Kubuntu image v2026.11.01-1:
# 62b3d9b0178d15351b82495f55fb6e31cd3c1e98349ce0336c693a2e33b7f8e7 is the sha256
# of the concatenated compressed parts (kubuntu-dby-w09-20261101.img.xz), NOT of
# the decompressed raw ext4 image dl/kubuntu.img, so leave the sha256 unset by
# default. The decompressed raw image has a known exact size instead.
KUBUNTU_IMG_SHA256="${KUBUNTU_IMG_SHA256:-}"
KUBUNTU_IMG_SIZE="${KUBUNTU_IMG_SIZE:-10284109824}"
# Set SKIP_UPSTREAM_SHA256=1 only for local/custom test images.
SKIP_UPSTREAM_SHA256="${SKIP_UPSTREAM_SHA256:-0}"

BOOT_FILES=(Image.gz sm8250-huawei-dby-w09.dtb dtbo.img ramdisk-payload.img cmdline.txt release.txt)
# Upstream svesnav Kubuntu helper paths (v2026.11.01-1, packaging/stage-matepad.sh):
# the root helper lives in /usr/local/sbin (not /usr/local/bin); the polkit policy
# annotation and the GUI launcher both reference that path.
BOOT_SWITCH_PATHS=(
  /usr/local/sbin/matepad-boot-harmonyos
  /usr/local/bin/matepad-boot-harmonyos-gui
  /usr/share/applications/matepad-boot-harmonyos.desktop
  /usr/share/polkit-1/actions/org.matepad.boot-harmonyos.policy
  /usr/local/share/matepad/boot-linux.sh
)

die() {
  echo "ERROR: $*" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Preflight checks: required tools and workspace state (fail before modifying)
# ---------------------------------------------------------------------------
for tool in tar grep sha256sum awk sed debugfs cp rm mv mkdir chmod touch ln readlink wc cat ls stat; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done

[ -f "$G/etc/fstab" ] || die "workspace not ready: missing $G/etc/fstab"
[ -d "$G/usr/lib/modules" ] || die "workspace not ready: missing $G/usr/lib/modules"
[ -s "$KUBUNTU_IMG" ] || die "workspace not ready: missing/empty $KUBUNTU_IMG"
[ -d "$BUNDLE_DIR" ] || die "workspace not ready: missing bundle directory $BUNDLE_DIR"
[ -s "$BUNDLE_DIR/linux-modules.tar.gz" ] || die "workspace not ready: missing/empty $BUNDLE_DIR/linux-modules.tar.gz"
[ -s "$BUNDLE_DIR/SHA256SUMS" ] || die "workspace not ready: missing/empty $BUNDLE_DIR/SHA256SUMS"
for f in "${BOOT_FILES[@]}"; do
  [ -s "$BUNDLE_DIR/$f" ] || die "workspace not ready: missing/empty $BUNDLE_DIR/$f"
done

if [ "$SKIP_UPSTREAM_SHA256" = "1" ]; then
  echo "WARN: SKIP_UPSTREAM_SHA256=1, skipping size/sha256 verification of $KUBUNTU_IMG"
else
  if [ -n "$KUBUNTU_IMG_SIZE" ]; then
    actual_kubuntu_size="$(stat -c %s "$KUBUNTU_IMG")"
    if [ "$actual_kubuntu_size" != "$KUBUNTU_IMG_SIZE" ]; then
      die "size mismatch for $KUBUNTU_IMG: expected $KUBUNTU_IMG_SIZE bytes, got $actual_kubuntu_size (set SKIP_UPSTREAM_SHA256=1 to skip for custom images)"
    fi
    echo "OK: verified size of $KUBUNTU_IMG ($actual_kubuntu_size bytes)"
  fi
  if [ -n "$KUBUNTU_IMG_SHA256" ]; then
    actual_kubuntu_sha256="$(sha256sum "$KUBUNTU_IMG" | awk '{print tolower($1)}')"
    expected_kubuntu_sha256="$(printf '%s' "$KUBUNTU_IMG_SHA256" | awk '{print tolower($0)}')"
    if [ "$actual_kubuntu_sha256" != "$expected_kubuntu_sha256" ]; then
      die "sha256 mismatch for $KUBUNTU_IMG: expected $expected_kubuntu_sha256, got $actual_kubuntu_sha256 (set SKIP_UPSTREAM_SHA256=1 to skip for custom images)"
    fi
    echo "OK: verified sha256 of $KUBUNTU_IMG"
  fi
fi

# ---------------------------------------------------------------------------
# 1. kernel modules: install svesnav kernel modules, then drop other versions
# ---------------------------------------------------------------------------
echo "==> [1/6] Installing kernel modules $NEW_KVER"
mkdir -p "$G/usr/lib/modules"
TAR_OPTS=(--no-same-owner)
tar_version="$(tar --version 2>/dev/null || true)"
tar_help="$(tar --help 2>/dev/null || true)"
if grep -qi 'GNU tar' <<< "$tar_version" \
  && grep -q -- '--xattrs' <<< "$tar_help"; then
  TAR_OPTS+=(--xattrs --xattrs-include='*')
fi
tar -xzf "$BUNDLE_DIR/linux-modules.tar.gz" -C "$G/usr/lib/modules" "${TAR_OPTS[@]}"

NEW_MOD_DIR="$G/usr/lib/modules/$NEW_KVER"
[ -d "$NEW_MOD_DIR" ] || die "new module directory missing after extraction: $NEW_MOD_DIR"
[ -n "$(ls -A "$NEW_MOD_DIR")" ] || die "new module directory is empty: $NEW_MOD_DIR"

shopt -s nullglob
for d in "$G/usr/lib/modules"/*; do
  [ -d "$d" ] || continue
  if [ "${d##*/}" != "$NEW_KVER" ]; then
    rm -rf -- "$d"
  fi
done
shopt -u nullglob

remaining_modules="$(ls -A "$G/usr/lib/modules")"
[ "$remaining_modules" = "$NEW_KVER" ] || die "unexpected entries remain under $G/usr/lib/modules: $remaining_modules"
echo "modules: $remaining_modules"

# ---------------------------------------------------------------------------
# 2. boot bundle for svesnav installer
# ---------------------------------------------------------------------------
echo "==> [2/6] Copying boot bundle"
BOOT_DIR="$G/usr/lib/matepad/linux-boot"
mkdir -p "$BOOT_DIR"
for f in "${BOOT_FILES[@]}"; do
  cp -- "$BUNDLE_DIR/$f" "$BOOT_DIR/$f"
done

if ! awk '
  BEGIN {
    split("Image.gz sm8250-huawei-dby-w09.dtb dtbo.img ramdisk-payload.img cmdline.txt release.txt", files, " ")
    for (i = 1; i <= 6; i++) want[files[i]] = 1
    want_count = 6
  }
  NF >= 2 {
    p = $2
    sub(/^\*/, "", p)
    while (p ~ /^\.\//) sub(/^\.\//, "", p)
    if (p in want) {
      matched++
      if (p in seen) dup = 1
      else { seen[p] = 1; unique++ }
      print $0
    }
  }
  END {
    if (matched != want_count || unique != want_count || dup) {
      print "ERROR: expected exactly 6 boot checksum entries, matched=" matched " unique=" unique > "/dev/stderr"
      exit 1
    }
  }
' "$BUNDLE_DIR/SHA256SUMS" > "$BOOT_DIR/SHA256SUMS"; then
  rm -f -- "$BOOT_DIR/SHA256SUMS"
  die "failed to extract exactly 6 core boot entries from $BUNDLE_DIR/SHA256SUMS"
fi

matched_boot_lines="$(wc -l < "$BOOT_DIR/SHA256SUMS")"
[ "$matched_boot_lines" -eq 6 ] || die "expected 6 matched boot checksum lines, got $matched_boot_lines"
(cd "$BOOT_DIR" && sha256sum -c SHA256SUMS) || die "boot bundle checksum verification failed"

# ---------------------------------------------------------------------------
# 3. boot-switch (Restart to HarmonyOS) from kubuntu image via debugfs
# ---------------------------------------------------------------------------
echo "==> [3/6] Porting boot-switch from Kubuntu image"
for p in "${BOOT_SWITCH_PATHS[@]}"; do
  target="$G$p"
  mkdir -p -- "${target%/*}"
  rm -f -- "$target"
  debugfs -R "dump $p $target" "$KUBUNTU_IMG"
  [ -s "$target" ] || die "failed to dump $p from $KUBUNTU_IMG"
done

POLICY_FILE="$G/usr/share/polkit-1/actions/org.matepad.boot-harmonyos.policy"
DESKTOP_FILE="$G/usr/share/applications/matepad-boot-harmonyos.desktop"
grep -q 'org.freedesktop.policykit.exec.path">/usr/local/sbin/matepad-boot-harmonyos<' "$POLICY_FILE" \
  || die "polkit policy does not reference /usr/local/sbin/matepad-boot-harmonyos"
grep -qE '^[[:space:]]*Exec=/usr/local/bin/matepad-boot-harmonyos-gui[[:space:]]*$' "$DESKTOP_FILE" \
  || die "desktop entry does not launch /usr/local/bin/matepad-boot-harmonyos-gui"
grep -q '/usr/local/share/matepad/boot-linux.sh' "$G/usr/local/sbin/matepad-boot-harmonyos" \
  || die "harmonyos helper does not reference /usr/local/share/matepad/boot-linux.sh"
if grep -qE '^[[:space:]]*OnlyShowIn=KDE[[:space:];]*$' "$DESKTOP_FILE"; then
  sed -i -E '/^[[:space:]]*OnlyShowIn=KDE[[:space:];]*$/d' "$DESKTOP_FILE"
  echo "removed OnlyShowIn=KDE from $DESKTOP_FILE"
fi

GUI_BIN="$G/usr/local/bin/matepad-boot-harmonyos-gui"
cat > "$GUI_BIN" <<'GUI_EOF'
#!/bin/bash
# GNOME/zenity replacement for the upstream kdialog launcher.
set -u

if ! command -v zenity >/dev/null 2>&1; then
  echo "ERROR: zenity is not installed; install zenity or run /usr/local/sbin/matepad-boot-harmonyos directly." >&2
  exit 1
fi
if ! command -v pkexec >/dev/null 2>&1; then
  echo "ERROR: pkexec is not installed; install polkit or run /usr/local/sbin/matepad-boot-harmonyos as root." >&2
  exit 1
fi

if ! zenity --question \
  --title="Restart to HarmonyOS" \
  --text="Reboot into HarmonyOS now?" \
  --ok-label="Restart" \
  --cancel-label="Cancel"; then
  exit 0
fi

exec pkexec /usr/local/sbin/matepad-boot-harmonyos
GUI_EOF

chmod +x "$G/usr/local/sbin/matepad-boot-harmonyos" "$GUI_BIN"
chmod 644 "$G/usr/local/share/matepad/boot-linux.sh"

# ---------------------------------------------------------------------------
# 4. disable Snowpath misc-account firstboot (svesnav installer creates user)
# ---------------------------------------------------------------------------
echo "==> [4/6] Disabling dby-firstboot"
mkdir -p "$G/etc/systemd/system"
rm -f -- "$G/etc/systemd/system/multi-user.target.wants/dby-firstboot.service"

shopt -s nullglob
for link in "$G"/etc/systemd/system/*.wants/dby-firstboot.service; do
  rm -f -- "$link"
done
shopt -u nullglob

FIRSTBOOT_MASK="$G/etc/systemd/system/dby-firstboot.service"
rm -f -- "$FIRSTBOOT_MASK"
ln -sf /dev/null "$FIRSTBOOT_MASK"
mkdir -p "$G/etc/dby"
touch "$G/etc/dby/account.done"

[ -L "$FIRSTBOOT_MASK" ] || die "dby-firstboot mask is not a symlink: $FIRSTBOOT_MASK"
[ "$(readlink "$FIRSTBOOT_MASK")" = "/dev/null" ] || die "dby-firstboot mask does not point to /dev/null"
[ ! -e "$G/etc/systemd/system/multi-user.target.wants/dby-firstboot.service" ] \
  && [ ! -L "$G/etc/systemd/system/multi-user.target.wants/dby-firstboot.service" ] \
  || die "dby-firstboot is still enabled in multi-user.target.wants"
shopt -s nullglob
remaining_firstboot_links=("$G"/etc/systemd/system/*.wants/dby-firstboot.service)
shopt -u nullglob
if [ "${#remaining_firstboot_links[@]}" -ne 0 ]; then
  die "dby-firstboot enablement links still present: ${remaining_firstboot_links[*]}"
fi
[ -f "$G/etc/dby/account.done" ] || die "missing $G/etc/dby/account.done"

# ---------------------------------------------------------------------------
# 5. remove U-Boot FIT images from root
# ---------------------------------------------------------------------------
echo "==> [5/6] Removing U-Boot FIT images"
rm -f -- "$G"/dby-w09-kubuntu*.itb

# ---------------------------------------------------------------------------
# 6. fstab noatime (idempotent; handles space- or tab-separated fields)
# ---------------------------------------------------------------------------
echo "==> [6/6] Setting noatime on root filesystem"
FSTAB="$G/etc/fstab"
FSTAB_TMP="$FSTAB.tmp.$$"
if ! awk -F'[[:space:]]+' -v OFS='\t' '
  /^[[:space:]]*$/ { print; next }
  /^[[:space:]]*#/ { print; next }
  {
    if ($0 ~ /^[[:space:]]*LABEL=LINUX70ROOT[[:space:]]+\/[[:space:]]+/) {
      sub(/^[[:space:]]+/, "")
      n = split($4, opts, ",")
      has_noatime = 0
      dup_noatime = 0
      for (i = 1; i <= n; i++) {
        if (opts[i] == "noatime") {
          has_noatime = 1
          dup_noatime++
        }
      }
      if (!has_noatime) {
        $4 = ($4 == "" ? "noatime" : $4 ",noatime")
      } else if (dup_noatime > 1) {
        out = ""
        kept = 0
        for (i = 1; i <= n; i++) {
          if (opts[i] == "noatime") {
            if (kept) continue
            kept = 1
          }
          out = (out == "" ? opts[i] : out "," opts[i])
        }
        $4 = out
      }
    }
    print
  }
' "$FSTAB" > "$FSTAB_TMP"; then
  rm -f -- "$FSTAB_TMP"
  die "failed to rewrite $FSTAB"
fi
mv -f -- "$FSTAB_TMP" "$FSTAB"
cat "$FSTAB"

awk '
  {
    line = $0
    sub(/^[[:space:]]+/, "", line)
    if (line ~ /^#/ || line == "") next
    n = split(line, f, /[[:space:]]+/)
    if (f[1] == "LABEL=LINUX70ROOT" && f[2] == "/") {
      found++
      m = split(f[4], opts, ",")
      c = 0
      for (i = 1; i <= m; i++) if (opts[i] == "noatime") c++
      if (c != 1) bad = 1
    }
  }
  END {
    if (found != 1 || bad) {
      print "ERROR: fstab LABEL=LINUX70ROOT entry must contain exactly one noatime option" > "/dev/stderr"
      exit 1
    }
  }
' "$FSTAB" || die "fstab noatime assertion failed"

echo FUSION_ROOTFS_READY
