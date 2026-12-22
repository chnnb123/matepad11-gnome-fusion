#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0+
set -euo pipefail
export LC_ALL=C
if [[ $# != 2 ]]; then
    echo "Usage: bash build-uboot.sh UPSTREAM_TARBALL NEW_WORK_DIR" >&2
    exit 2
fi
root=$(cd "$(dirname "$0")" && pwd -P)
archive=$(realpath -e -- "$1")
dest=$(realpath -m -- "$2")
[[ ! -e "$dest" && ! -L "$dest" ]] || { echo 'Need a new output directory' >&2; exit 1; }
mkdir -p -- "$dest"/{source,build,release}
src=$dest/source
obj=$dest/build
out=$dest/release
export SOURCE_DATE_EPOCH=1791417600 KBUILD_BUILD_USER=builder KBUILD_BUILD_HOST=offline
cross=${CROSS_COMPILE:-aarch64-linux-gnu-}
build() {
    echo "f943a88389c8fd70a6b0d061a88267465e143c7ca6ea2b75837ab20f5b60c739  $archive" | sha256sum -c -
    tar xzf "$archive" --strip-components=1 -C "$src"
    local i file
    local series=("$root"/patches/*.patch)
    [[ ${#series[@]} == 19 ]] || exit 1
    for i in "${!series[@]}"; do
        file=${series[i]}
        [[ ${file##*/} == "$(printf '%04d-' "$((i+1))")"* ]] || exit 1
        echo "Applying ${file##*/}"
        patch -d "$src" -p1 --batch --forward --fuzz=0 < "$file"
    done
    cp "$root"/board/{sd,ufs,framebuffer}-private.dtsi "$src/arch/arm/dts/"
    cp "$root/board/partition-private.h" "$src/include/misc-partition-private.h"
    # BOARDDIR is empty for CONFIG_SYS_BOARD="" even though VENDOR is qualcomm.
    cp "$root/board/dby-w09.env" "$src/board/dby-w09.env"
    cp "$root/configs/dby-w09.config" "$obj/.config"
    local mk=(make -C "$src" O="$obj" ARCH=arm CROSS_COMPILE="$cross")
    "${mk[@]}" olddefconfig
    for i in ARM64 LINUX_KERNEL_IMAGE_HEADER BOARD_LATE_INIT CMD_BOOTMENU CMD_RUN HUSH_PARSER CMD_BCB UFS SCSI CMD_EXT4 FS_EXT4 FIT CMD_BOOTM CMD_FASTBOOT USB_FUNCTION_FASTBOOT USB_DWC3_GENERIC BUTTON_KEYBOARD BUTTON_CMD BUTTON_DBY_PMIC_GPIO VIDEO_SIMPLE VIDEO_COPY VIDEO_DAMAGE VIDEO_BPP32 CONSOLE_TRUETYPE CONSOLE_TRUETYPE_NIMBUS GZIP CRC32 ENV_IS_NOWHERE LMB; do
        grep -Fxq "CONFIG_$i=y" "$obj/.config" || { echo "Missing CONFIG_$i"; exit 1; }
    done
    if grep -E '^CONFIG_(DBY_TWRP|CONSOLE_ROTATION|FASTBOOT_FLASH.*|FASTBOOT_UUU_SUPPORT|FASTBOOT_OEM_.*|FASTBOOT_CMD_OEM_.*|MMC_WRITE|CMD_EXT4_WRITE|CMD_SAVEENV|CMD_ERASEENV|QCOM_GENI|SYS_I2C_GENI|DM_I2C)=y$' "$obj/.config"; then
        echo "Unexpected configuration" >&2
        exit 1
    fi
    grep -Fxq 'CONFIG_SYS_MALLOC_F_LEN=0x8000' "$obj/.config"
    grep -Fxq 'CONFIG_ENV_SOURCE_FILE="dby-w09"' "$obj/.config"
    grep -Fxq 'CONFIG_BOOTCOMMAND="run menucmd"' "$obj/.config"
    "${mk[@]}" -j"${JOBS:-4}"
    "${cross}nm" --defined-only "$obj/u-boot" > "$obj/symbols"
    for i in dby_b1_pick dby_stage_mark clk_enable_gpll0 misc_bcb_arm misc_block_gate misc_scsi_gate misc_transport_gate video_sync do_run do_bootmenu; do
        grep -Eq "[[:space:]]$i$" "$obj/symbols" || { echo "Missing symbol $i"; exit 1; }
    done
    for i in dby_rt8555_backlight_init geni_se_of_to_plat geni_i2c_probe qcom_geni_fw_initialise; do
        if grep -Eq "[[:space:]]$i$" "$obj/symbols"; then
            echo "Unexpected GENI/RT8555 symbol $i" >&2
            exit 1
        fi
    done
    python3 - "$obj/u-boot.bin" <<'PY'
import gzip, pathlib, re, sys
b = pathlib.Path(sys.argv[1]).read_bytes()
def need(ok, why):
    if not ok:
        raise SystemExit(why)
need(64 < len(b) <= 16 * 1024**2 and b[56:60] == b'ARM\x64', 'arm64 header or size')
head = b[:4 * 1024**2]
need(re.search(rb'U-Boot 2026\.10[0-9A-Za-z.\-]* \([^)\x00\n]{4,60}\)', head), 'version')
need(b'/dby-w09-kubuntu.itb' in head, 'Snowpath FIT marker')
for s in [b'bootcmd=run menucmd', b'menucmd=bootmenu', b'bootmenu_delay=10',
          b'boot_harmonyos=bcb load scsi 0 misc && bcb clear command && bcb store && reset',
          b'boot_main=dbyfit /dby-w09-kubuntu.itb']:
    need(s+b'\0' in b, s)
for prefix, count in [(b'bootmenu_', 6), (b'button_cmd_', 3)]:
    for n in range(count):
        need(prefix + str(n).encode() + b'=' in b, 'missing menu/key')
print('arm64 and menu OK, raw bytes', len(b), 'gzip estimate', len(gzip.compress(b, mtime=0)))
PY
    cp -- "$obj"/{u-boot.bin,.config} "$out/"
    (cd "$out" && sha256sum u-boot.bin .config > sha256sums.txt && sha256sum -c sha256sums.txt)
}
build 2>&1 | tee "$out/build.log"
