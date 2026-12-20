#!/bin/bash
# Fusion build: lreykawn GNOME rootfs + svesnav kernel/modules/boot bundle.
set -euo pipefail
cd "$(dirname "$0")"
G=work/gnome
# 1. kernel modules: replace 7.2.10 with svesnav 7.0.14
rm -rf "$G/usr/lib/modules/7.2.10-dby-w09"
mkdir -p "$G/usr/lib/modules"
tar -xzf work/bundle/linux-modules.tar.gz -C "$G/usr/lib/modules" --no-same-owner 2>/dev/null || tar -xzf work/bundle/linux-modules.tar.gz -C "$G/usr/lib/modules"
ls "$G/usr/lib/modules"
# 2. boot bundle for svesnav installer
mkdir -p "$G/usr/lib/matepad/linux-boot"
for f in Image.gz sm8250-huawei-dby-w09.dtb dtbo.img ramdisk-payload.img cmdline.txt release.txt; do
  cp "work/bundle/$f" "$G/usr/lib/matepad/linux-boot/"
done
(cd work/bundle && grep -E ' (Image\.gz|sm8250-huawei-dby-w09\.dtb|dtbo\.img|ramdisk-payload\.img|cmdline\.txt|release\.txt)$' SHA256SUMS) > "$G/usr/lib/matepad/linux-boot/SHA256SUMS"
(cd "$G/usr/lib/matepad/linux-boot" && sha256sum -c SHA256SUMS)
# 3. boot-switch (Restart to HarmonyOS) from kubuntu image via debugfs
for p in /usr/local/bin/matepad-boot-harmonyos /usr/local/bin/matepad-boot-harmonyos-gui; do
  debugfs -R "dump $p $G$p" dl/kubuntu.img 2>/dev/null || true
done
debugfs -R "dump /usr/share/applications/matepad-boot-harmonyos.desktop $G/usr/share/applications/matepad-boot-harmonyos.desktop" dl/kubuntu.img 2>/dev/null || true
debugfs -R "dump /usr/share/polkit-1/actions/org.matepad.boot-harmonyos.policy $G/usr/share/polkit-1/actions/org.matepad.boot-harmonyos.policy" dl/kubuntu.img 2>/dev/null || true
chmod +x "$G/usr/local/bin/matepad-boot-harmonyos" "$G/usr/local/bin/matepad-boot-harmonyos-gui" 2>/dev/null || true
ls -la "$G/usr/local/bin/matepad-boot-harmonyos"* 2>/dev/null || echo "WARN boot-switch dump failed"
# 4. disable Snowpath misc-account firstboot (svesnav installer creates user)
rm -f "$G/etc/systemd/system/multi-user.target.wants/dby-firstboot.service"
mkdir -p "$G/etc/dby" && touch "$G/etc/dby/account.done"
# 5. remove U-Boot FIT images from root
rm -f "$G"/dby-w09-kubuntu*.itb
# 6. fstab noatime
sed -i 's|LABEL=LINUX70ROOT\t/\text4\tdefaults|LABEL=LINUX70ROOT\t/\text4\tdefaults,noatime|' "$G/etc/fstab"
cat "$G/etc/fstab"
echo FUSION_ROOTFS_READY
