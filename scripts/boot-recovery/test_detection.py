from pathlib import Path
from unittest.mock import patch
import sys
import runpy
import unittest

def audit(event,args):
    if event in ('subprocess.Popen','os.system','os.exec'):
        raise RuntimeError('real command not allowed')
sys.addaudithook(audit)
m = runpy.run_path(str(Path(__file__).with_name('matepad-boot-recover')))['fallback'].__globals__

class Detection(unittest.TestCase):
    def setUp(self):
        self.state={'/proc/device-tree/model':'Huawei DBY-W09',
                    m['BASE']+'project-id':'W2599Z1300',m['BASE']+'backend':'n9z',m['ESD']:'Y'}
        self.names={'Novatek N9Z Touchscreen','DBY-W09 Touchscreen'}
        self.running={'matepad-thp.service','matepad-pen.service'}
        self.module=True
        self.primary=False
        p=patch.dict(m,read=lambda key:self.state.get(key,''),
                     devices=lambda:self.names, active=lambda s:s in self.running)
        p.start()
        self.addCleanup(p.stop)
    def check(self,expected=False):
        with patch.object(Path,'is_dir',lambda path:self.module and path.as_posix()=='/sys/module/novatek_n9z'), \
             patch.object(Path,'exists',lambda path:self.primary and path.as_posix()=='/dev/thp'):
            self.assertIs(m['fallback'](),expected)
    def test_actual_fallback_names(self): self.check(True)
    def test_stale_backend(self):
        self.module=False; self.check()
    def test_primary_still_loaded(self):
        self.primary=True; self.check()
    def test_wrong_project(self):
        self.state[m['BASE']+'project-id']='unknown';self.check()
    def test_selection_in_progress(self):
        self.state[m['ESD']]='N';self.check()
    def test_bridge_missing(self):
        self.names.remove('DBY-W09 Touchscreen');self.check()
    def test_stopped_service(self):
        self.running.remove('matepad-pen.service');self.check()
    def test_other_model(self):
        self.state['/proc/device-tree/model']='unknown';self.check()
if __name__=='__main__': unittest.main()
