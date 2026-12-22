"""Install or restore only two known scripts. No systemctl mutation or sleep tests."""
import fcntl
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile

BASE = Path(__file__).resolve().parent
BACKUP = Path("/var/backups/matepad-screen-off-v1")
HOOK = Path("/etc/systemd/system/systemd-suspend.service.d/matepad.conf")
HOOK_HASH = "bd31d121c9a8a3b3969bcb8866bd50f4c7212e1f8e9076b420a5f8a49a54c20b"
FILES = {
    Path("/usr/local/libexec/dby-suspend-probe"): (
        "38d1e27a3793940bbba85304e4ec551df3c05361c6bcbc009bcb840ddcd98e96",
        "b0320bf03ac0be8d9f0833b792f20e343b06ff31d3a1fe1236dd7ab819dd5841"),
    Path("/usr/local/sbin/matepad-suspend"): (
        "93c8e5745bacaa0b62ee9753a49461b9ed50d7312fbcc7685eb0dcae2ae68ed6",
        "0942da0a299fd880752ffd04306b1090ba5b1fa09b18049396062f734f4984d9"),
}


def require(ok, why):
    if not ok:
        raise RuntimeError(str(why))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check(p, mode=0o755):
    s = p.lstat()
    require(s.st_mode == 0o100000 | mode and s.st_uid == os.geteuid() and s.st_gid == os.getegid(), p)
    return digest(p.read_bytes())


def ready():
    # Only root-owned, matching files can enable the policy.
    for p, expected in [(HOOK, HOOK_HASH)] + [(p, h[1]) for p, h in FILES.items()]:
        s = p.lstat()
        if (s.st_uid or s.st_gid or s.st_mode != (0o100644 if p == HOOK else 0o100755)
                or digest(p.read_bytes()) != expected):
            return False
    return True


def copy(src, dst):
    subprocess.run(["/usr/bin/cp", "--preserve=all", "--", src, dst], check=True)


def replace(target, src, data, expected):
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".power90-") as d:
        temp = Path(d) / target.name
        copy(src, temp)
        if data is not None:
            with temp.open("wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
        require(check(temp) == expected, temp)
        subprocess.run(["/bin/sh", "-n", temp], check=True)
        os.replace(temp, target)
        fd = os.open(target.parent, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def apply(files, backup, install):
    backup.mkdir(mode=0o700, exist_ok=True)
    require(backup.lstat().st_mode == 0o40700 and backup.stat().st_uid == os.geteuid(), backup)
    with (backup / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        before, new = {}, {}
        for p, (old, updated) in files.items():
            before[p] = check(p)
            require(before[p] in (old, updated), "unknown version " + str(p))
            b = backup / p.name
            if install:
                new[p] = (BASE / (p.name + ".new")).read_bytes()
                require(digest(new[p]) == updated, "bad candidate")
                if not b.exists():
                    require(before[p] == old, "original missing")
                    replace(b, p, None, old)
            require(check(b) == old, "backup mismatch")
        changed = []
        try:
            for p, pair in files.items():
                require(check(p) == before[p], "concurrent update")
                if before[p] != pair[install]:
                    changed.append(p)
                    replace(p, backup / p.name, new.get(p), pair[install])
            for p, pair in files.items():
                require(check(p) == pair[install], p)
                print(p.name, pair[install])
        except BaseException:
            # An interrupted restore should never re-enable the new policy.
            if install:
                for p in reversed(changed):
                    if check(p) == files[p][1]:
                        replace(p, backup / p.name, None, files[p][0])
            raise


def selftest():
    require(os.geteuid() != 0, "run selftest as the desktop user")
    with tempfile.TemporaryDirectory(dir=BASE) as d:
        sim = {Path(d) / p.name: pair for p, pair in FILES.items()}
        backup = Path(d) / "backup"
        for p in sim:
            copy(BASE / "original" / p.name, p)
        for mode in (True, True, False, False):
            apply(sim, backup, mode)
        victim = next(iter(sim))
        victim.write_bytes(b"local change")
        try:
            apply(sim, backup, True)
        except RuntimeError as e:
            require("unknown version" in str(e), e)
        else:
            raise RuntimeError("drift not rejected")
        print("install/restore twice and drift rejection OK")


if __name__ == "__main__":
    if sys.argv[1:] == ["selftest"]:
        selftest()
    else:
        require(sys.argv[1:] in (["install"], ["restore"]), "install or restore")
        require(os.geteuid() == 0, "administrator required")
        os.umask(0o077)
        install = sys.argv[1] == "install"
        if install:
            require(check(HOOK, 0o644) == HOOK_HASH, "unexpected systemd hook")
        require(subprocess.check_output(["/usr/bin/systemctl", "show", "-p", "ActiveState",
                                         "--value", "systemd-suspend.service"]).strip() == b"inactive",
                "suspend service busy")
        apply(FILES, BACKUP, install)
        print("system scripts verified", sys.argv[1])
