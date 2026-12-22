"""Read cached atomic KMS object properties without setting modes or probing outputs."""
import ctypes as c
from pathlib import Path


class Properties(c.Structure):
    _fields_ = [("count", c.c_uint32), ("ids", c.POINTER(c.c_uint32)),
                ("values", c.POINTER(c.c_uint64))]


class Header(c.Structure):
    _fields_ = [("id", c.c_uint32), ("flags", c.c_uint32), ("name", c.c_char * 32)]


def panel_off():
    [connector] = Path("/sys/class/drm").glob("card*-DSI-1")
    card = connector.name.split("-")[0]
    lib = c.CDLL("libdrm.so.2")
    lib.drmSetClientCap.argtypes = [c.c_int, c.c_uint64, c.c_uint64]
    lib.drmModeObjectGetProperties.argtypes = [c.c_int, c.c_uint32, c.c_uint32]
    lib.drmModeObjectGetProperties.restype = c.POINTER(Properties)
    lib.drmModeGetProperty.argtypes = [c.c_int, c.c_uint32]
    lib.drmModeGetProperty.restype = c.POINTER(Header)
    for fn, typ in [(lib.drmModeFreeProperty, Header), (lib.drmModeFreeObjectProperties, Properties)]:
        fn.argtypes, fn.restype = [c.POINTER(typ)], None

    def query(number, kind, key):
        props = lib.drmModeObjectGetProperties(fd, number, kind)
        if not props:
            raise OSError("DRM object")
        try:
            p = props.contents
            for i in range(p.count):
                prop = lib.drmModeGetProperty(fd, p.ids[i])
                if not prop:
                    raise OSError("DRM property")
                try:
                    if prop.contents.name == key:
                        return p.values[i]
                finally:
                    lib.drmModeFreeProperty(prop)
        finally:
            lib.drmModeFreeObjectProperties(props)
        raise OSError("missing DRM property")

    with open("/dev/dri/" + card, "rb", buffering=0) as device:
        fd = device.fileno()
        if lib.drmSetClientCap(fd, 3, 1):  # ATOMIC, per file descriptor only
            raise OSError("DRM atomic client")
        crtc = query(int((connector / "connector_id").read_text()), 0xc0c0c0c0, b"CRTC_ID")
        return crtc == 0 or query(crtc, 0xcccccccc, b"ACTIVE") == 0
