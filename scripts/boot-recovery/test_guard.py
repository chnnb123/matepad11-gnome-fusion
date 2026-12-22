import unittest
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace
import json
import runpy
import sys
import tempfile

def audit(event, args):
    if event in ('subprocess.Popen','os.system','os.exec'):
        raise RuntimeError('real command in offline test')
sys.addaudithook(audit)
m = runpy.run_path(str(Path(__file__).with_name('matepad-boot-recover')))['boot'].__globals__

class Guard(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.t, self.mode, self.restarts, self.rotates = 15,0,0,0
        self.sequence=[]
        self.n9, self.esd, self.single, self.open, self.hold, self.turn = True,24,True,True,True,0
        self.fail = ''
        folder=Path(tmp.name)
        def read(path):
            if str(path)==m['BASE']+'project-id': return 'W2599Z1300'
            if str(path).endswith('model'): return 'Huawei DBY-W09'
            return ''
        self.hit=None
        self.untouched=True
        opts=dict(evidence=lambda:self.hit,untouched=lambda:self.untouched,STAMP=folder/'stamp', WAKE=folder/'wake', read=read,
                  age=lambda:self.t, time=SimpleNamespace(sleep=self.sleep),
                  display=lambda:'Off' if self.mode else 'On',
                  session=lambda:self.open, DRM=folder, right_up=lambda:self.hold,
                  run=self.run_cmd, primary=lambda:not self.n9, fallback=lambda:self.n9)
        p=patch.dict(m,opts)
        p.start()
        self.addCleanup(p.stop)
    def sleep(self,dt):
        self.t+=dt
    def run_cmd(self,*args,**kw):
        if 'journalctl' in args[0]:
            self.assertIn('-b',args)
            return '' if self.esd is None else '[    %d.000001] event'%self.esd
        if 'restart' in args:
            self.assertEqual(args[-1],'matepad-thp.service')
            self.assertEqual(self.mode,0)
            self.restarts+=1
            if self.fail!='fallback': self.n9=False
            return ''
        self.assertTrue(kw.get('desktop'))
        if 'GetActive' in args: return 'b true' if self.fail=='saver' else 'b false'
        if 'get-property' in args: return 'i %s'%self.mode
        if 'set-property' in args:
            self.sequence.append(int(args[-1]))
            if self.fail=='wake' and args[-1]=='0': return None
            self.mode=int(args[-1])
            if self.fail=='lost' and self.mode==3: return None
            return ''
        if 'GetCurrentState' in args:
            if self.fail=='state': return 'not-json'
            return json.dumps({'data':[1,[[['DSI-1']]]*(1 if self.single else 2),[[0,0,1.7486,self.turn,True,[['DSI-1']]]],{}]})
        if 'is-enabled' in args: return 'enabled'
        if 'start' in args:
            self.assertEqual(args[-1],'matepad-default-landscape.service')
            self.rotates+=1
            return ''
        raise AssertionError(args)
    def expect(self,seq=(),restart=0,rotate=0):
        m['boot']()
        self.assertEqual((self.sequence,self.restarts,self.rotates),(list(seq),restart,rotate))
    def test_recover_once(self):
        self.expect([3,0],1,1)
        self.expect([3,0],1,1)
    def test_normal(self):
        self.n9=False; self.turn=3; self.expect()
    def test_direction_only(self):
        self.n9=False; self.expect(rotate=1)
    def test_no_event(self):
        self.esd=None; self.expect(rotate=1)
    def test_late_event(self):
        self.esd=91; self.expect(rotate=1)
    def test_locked(self):
        self.open=False; self.expect()
    def test_external(self):
        self.single=False; self.expect()
    def test_already_asleep(self):
        self.mode=3; self.expect()
    def test_upright(self):
        self.hold=False; self.expect([3,0],1)
    def test_late_service(self):
        self.t=200; self.expect()
    def test_no_second_retry(self):
        self.fail='fallback'; self.expect([3,0],1,1)
    def test_lost_off_reply(self):
        self.fail='lost'; self.expect([3,0],0,1)
        self.assertEqual(self.mode,0)
    def test_bad_config(self):
        self.fail='state'; self.expect()
    def test_unconfirmed_wake(self):
        self.fail='wake'; self.expect([3,0,0])
        self.assertTrue(m['WAKE'].exists())
        self.fail=''; self.assertTrue(m['wake']())
        self.assertFalse(m['WAKE'].exists())
    def test_stop_post_idle(self):
        self.assertTrue(m['wake']()); self.assertEqual(self.sequence,[])
    def test_changed_posture(self):
        with patch.dict(m, right_up=iter([True,False]).__next__):
            self.n9=False; self.expect()

    def bad_frames(self):
        self.n9=False
        self.hit=((17,10,42),16570)
        self.turn=3
    def test_primary_cycle_once(self):
        self.bad_frames()
        self.expect([3,0])
        self.expect([3,0])
    def test_primary_sideways_not_reapplied(self):
        self.bad_frames(); self.turn=1; self.expect([3,0])
    def test_primary_late_portrait(self):
        self.bad_frames(); self.turn=0; self.expect([3,0],0,1)
    def test_primary_locked(self):
        self.bad_frames(); self.open=False; self.expect()
    def test_primary_off(self):
        self.bad_frames(); self.mode=3; self.expect()
    def test_primary_saver(self):
        self.bad_frames(); self.fail='saver'; self.expect()
    def test_primary_external(self):
        self.bad_frames(); self.single=False; self.expect()
    def test_primary_already_cycled(self):
        self.bad_frames(); self.untouched=False; self.expect()
    def test_primary_late(self):
        self.bad_frames(); self.t=51; self.expect()
    def test_primary_lost_reply(self):
        self.bad_frames(); self.fail='lost'; self.expect([3,0])
    def test_primary_changed_pid(self):
        self.bad_frames()
        with patch.dict(m,evidence=iter([self.hit,((19,10,42),16570)]).__next__): self.expect()
    def test_primary_wake_failed(self):
        self.bad_frames(); self.fail='wake'; self.expect([3,0,0])
    def test_primary_reinitialized(self):
        self.bad_frames()
        with patch.dict(m,untouched=iter([True,False]).__next__): self.expect()
    def test_primary_past_cutoff(self):
        self.bad_frames()
        def delayed():
            self.t=53
            return True
        with patch.dict(m,untouched=delayed): self.expect()

if __name__=='__main__': unittest.main(verbosity=2)
