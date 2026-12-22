#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Offline-only DBY-W09 v2 recovery packer. No signing and no device I/O."""
import argparse
import gzip
import hashlib
from pathlib import Path
import re
import runpy
import struct
import sys

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
TOOL = HERE.parent / "ref/youzjuzi-uboot/tools/pack-recovery.py"
TOOL_HASH = "2ea38d2f099eb681d9d74f1fcafc567f3a94f7b3cf57eb54504a72af28bdd850"


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def check_raw(raw):
    require(64 < len(raw) <= 16 << 20 and raw[56:60] == b"ARM\x64", "arm64 Image")
    head = raw[:4 << 20]
    ver = re.search(rb"U-Boot (\d{4}\.\d{2}[0-9A-Za-z.\-]*)", head)
    date = re.search(rb"U-Boot \d{4}\.\d{2}[0-9A-Za-z.\-]* \(([^)\x00\n]{4,60})\)", head)
    require(ver and ver[1].startswith(b"2026.10") and date and b"/dby-w09-kubuntu.itb" in head,
            "Snowpath version, date or FIT marker missing")
    print("Snowpath", ver[1].decode(), date[1].decode("ascii", "replace"))


def make(tool, base, raw):
    check_raw(raw)
    old, ram, overlay, dtb, coverage = tool["parse"](base)
    vb_off, vb_size = struct.unpack_from(">QQ", base, len(base) - 44)
    require(0 < coverage <= vb_off and vb_size > 0 and vb_off + vb_size <= len(base) - 64,
            "invalid AVB extent")
    require(tool["assemble"](base, old)[0] == base, "base does not round-trip")
    # Match Unix `gzip -n` header (OS=3) used by stock recovery, youzjuzi and Snowpath.
    gz = bytearray(gzip.compress(raw, compresslevel=9, mtime=0))
    gz[9] = 3
    kernel = bytes(gz)
    require(len(kernel) >= 10 and kernel[9] == 3, "expected Unix gzip OS=3 header")
    packed, end, limit = tool["assemble"](base, kernel)
    require(limit == coverage and end <= coverage and len(packed) == len(base)
            and packed[limit:] == base[limit:], "AVB boundary")
    k, r, o, d, c = tool["parse"](packed)
    require(k == kernel and k[9] == 3 and gzip.decompress(k) == raw and c == limit,
            "kernel verification")
    h = hashlib.sha1()
    for segment in (k, r, b"", o, d):
        h.update(segment)
        h.update(struct.pack("<I", len(segment)))
    require(h.digest() == packed[576:596], "v2 header id")
    print("raw u-boot", len(raw), "bytes, sha256", sha(raw))
    print("kernel gzip", len(k), "bytes, os", k[9], "sha256", sha(k))
    print("header id", h.hexdigest())
    for name, x, y in (("ramdisk", ram, r), ("dtbo", overlay, o), ("dtb", dtb, d)):
        require(len(y) > 0 and sha(x) == sha(y), name)
        print(name, sha(y))
    print("free before AVB", limit - end, "bytes. AVB metadata retained, new kernel NOT authenticated.")
    print("result", len(packed), "bytes, sha256", sha(packed))
    return packed


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--base", type=Path, required=True)
    ap.add_argument("--expect-base-sha256", required=True)
    ap.add_argument("--kernel", type=Path, required=True)
    ap.add_argument("--tool", type=Path, default=TOOL)
    ap.add_argument("--out", type=Path, help="omit for memory-only checks")
    a = ap.parse_args()
    require(sha(a.tool.read_bytes()) == TOOL_HASH, "packer digest mismatch")
    require(a.base.is_file() and a.base.stat().st_size == 100663296, "expected full 96 MiB recovery")
    base = a.base.read_bytes()
    require(sha(base) == a.expect_base_sha256.lower(), "base digest mismatch")
    packed = make(runpy.run_path(str(a.tool)), base, a.kernel.read_bytes())
    if a.out:
        out_res = a.out.resolve()
        require(out_res.suffix == ".img" and not str(out_res).startswith("/dev/"),
                "only a new .img file path is permitted")
        require(HERE.resolve() not in out_res.parents,
                "refusing to write binary recovery image inside source directory")
        out_res.parent.mkdir(parents=True, exist_ok=True)
        with out_res.open("xb") as fp:
            fp.write(packed)
        require(out_res.read_bytes() == packed, "output verification")


if __name__ == "__main__":
    main()
