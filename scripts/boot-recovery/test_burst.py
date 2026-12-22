import runpy
import unittest
from pathlib import Path
from unittest.mock import patch
m=runpy.run_path(str(Path(__file__).with_name('matepad-boot-recover')))['burst'].__globals__
def stream(n=30, step=30, start=12000, kinds=(0,1)):
    labels=['926011010_DMDI_THP_HARDWARE_RAW_JUMP','926011028_DMDI_THP_TSA_RAW_OVER_LIMIT']
    return ''.join(f'aptouch_daemon: process_hwexcp, DMD triggered, {labels[k]}\naptouch_daemon: process_hwexcp, time:{start+i*step+k}, x\n' for i in range(n) for k in kinds).encode()
class Burst(unittest.TestCase):
    def test_threshold(self): self.assertEqual(m['burst'](stream(),32),12871)
    def test_below(self): self.assertIsNone(m['burst'](stream(29),32))
    def test_spread(self): self.assertIsNone(m['burst'](stream(step=110),32))
    def test_single_class(self): self.assertIsNone(m['burst'](stream(100,kinds=[0]),32))
    def test_late(self): self.assertIsNone(m['burst'](stream(start=46000),52))
    def test_future(self): self.assertIsNone(m['burst'](stream(),11))
    def test_truncated(self): self.assertIsNone(m['burst'](stream()[:-12],32))
    def test_no_journal(self):
        with patch.dict(m,run=lambda *_a,**_k:None): self.assertFalse(m['untouched']())
    def test_mode(self):
        event='[    1.741321] matepad11 kernel: panel-novatek-nt36523 ae94000.dsi.0: panel: mode 120 Hz\n'
        for extra, expected in [('',True),(event,False),('esd: reset done', False), ('esd: resetting pipe',False)]:
            with patch.dict(m,run=lambda *_a,**_k:event+extra):
                self.assertEqual(m['untouched'](), expected)
