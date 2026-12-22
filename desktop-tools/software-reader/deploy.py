#!/usr/bin/python3
import os,pathlib,hashlib,shutil,sys,tempfile,subprocess
P=pathlib.Path
h=P.home()
b=P(__file__).resolve().parent
root=h/'.local/share/matepad-software-zh'
files=[P(t.split('  ',1)[1]) for t in (b/'before').read_text().splitlines()]
def check(path):
 return hashlib.sha256(path.read_bytes()).hexdigest()
def put(src,dst):
 with tempfile.NamedTemporaryFile(dir=dst.parent,delete=False) as f:tmp=P(f.name)
 try:
  shutil.copy2(src,tmp); tmp.replace(dst)
 finally:tmp.unlink(missing_ok=True)
def setup():
 assert len(files)==4
 subprocess.run(['sha256sum','--check',str(b/'before')],cwd=h,check=True)
 subprocess.run(['sha256sum','--check','abi','model.sha256'],cwd=root,check=True)
 for path in files:
  src=b/path
  data=src.read_text()
  if str(path).startswith('.local/share/applications/'):
   assert data.count('Exec=gnome-software %U')==1
   data=data.replace('Exec=gnome-software %U','Exec='+str(root/'launch')+' %U')
  else:
   old='Exec=/usr/bin/env LANGUAGE=zh_CN:zh-Hans-CN:zh-CN:zh-Hans:zh_CN.UTF-8:zh /usr/bin/gnome-software --gapplication-service'
   assert data.count(old)==1
   data=data.replace(old,'Exec='+str(root/'launch')+' --gapplication-service')
  dst=b/'new'/path
  dst.parent.mkdir(exist_ok=True,parents=True)
  dst.write_text(data);dst.chmod(src.stat().st_mode&0o777)
# 只接受备份或本次生成的版本，避免回退时覆盖用户后续编辑。
def apply(restore):
 old,new=(b/'new',b) if restore else (b,b/'new')
 for path in files:
  t=h/path
  if t.is_symlink() or check(t) not in (check(old/path),check(new/path)):sys.exit('文件有后续修改，已停止 '+str(path))
 changed=[]
 try:
  for path in files:
   t=h/path
   if check(t)==check(new/path):continue
   put(new/path,t);changed.append(path)
  assert all(check(h/path)==check(new/path) for path in files)
 except BaseException:
  for path in changed:put(old/path,h/path)
  raise
 print('Restored' if restore else 'Installed',len(changed))
if sys.argv[1]=='prepare':setup()
elif sys.argv[1]=='install':apply(False)
elif sys.argv[1]=='restore':apply(True)
else:sys.exit(1)
