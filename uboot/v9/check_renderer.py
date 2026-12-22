"""Build and check the personal V9 renderer only. No boot image or device access."""
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
EXPECTED = "d4eb0dee5394ff20cef56aaa9d5d968719130a30184c77c7897f4cc6f310ff61"


def main():
    zig = os.environ.get("ZIG", "zig")
    with tempfile.TemporaryDirectory(prefix="v9-check-") as folder:
        env = dict(os.environ, ZIG_GLOBAL_CACHE_DIR=folder, ZIG_LOCAL_CACHE_DIR=folder)

        def run(*args):
            subprocess.run([zig, *args], check=True, cwd=folder, env=env)

        target = "aarch64-freestanding-none"
        run("cc", "-target", target, "-ffreestanding", "-fno-builtin", "-ffixed-x18",
            "-mgeneral-regs-only", "-fno-stack-protector", "-Oz", "-include",
            HERE / "sizes.h", "-Wall", "-Werror", "-c", HERE / "focus.c", "-o", "focus.o")
        run("cc", "-target", target, "-c", HERE / "entry.S", "-o", "entry.o")
        run("ld.lld", "--oformat=binary", "-T", HERE / "focus.ld", "entry.o", "focus.o",
            "-o", "render.bin")
        data = (Path(folder) / "render.bin").read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        print(len(data), digest)
        if len(data) != 795 or digest != EXPECTED:
            raise SystemExit("Renderer differs from V9. Check Zig version and source files.")


if __name__ == "__main__":
    main()
