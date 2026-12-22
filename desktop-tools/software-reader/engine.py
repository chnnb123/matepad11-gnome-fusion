#!/usr/bin/python3
import os,sys,json,re,hashlib,time,pathlib,subprocess,resource,fcntl
R=pathlib.Path(__file__).resolve().parent
D=R/'model'
cache=pathlib.Path(os.environ.get('XDG_CACHE_HOME') or pathlib.Path.home()/'.cache')/'matepad-software-zh'
os.umask(0o077)
# 先限制推理进程创建和连接套接字。加载规则失败时终止翻译，窗口仍可查看原文。
def offline():
 import ctypes as C,errno
 sec=C.CDLL("libseccomp.so.2")
 sec.seccomp_init.restype=C.c_void_p
 sec.seccomp_init.argtypes=[C.c_uint]
 sec.seccomp_load.argtypes=[C.c_void_p]
 sec.seccomp_release.argtypes=[C.c_void_p]
 sec.seccomp_rule_add.argtypes=[C.c_void_p,C.c_uint,C.c_int,C.c_uint]
 ctx=sec.seccomp_init(0x7fff0000)
 if not ctx:raise RuntimeError
 for call in [b"socket",b"connect"]:
  n=sec.seccomp_syscall_resolve_name(call)
  if n<0 or sec.seccomp_rule_add(ctx,0x50000|errno.EPERM,n,0):raise RuntimeError
 if sec.seccomp_load(ctx):raise RuntimeError
 sec.seccomp_release(ctx)
def key(info):
 return hashlib.sha256(json.dumps(['opus-046f55-zh-v4',info],ensure_ascii=False).encode()).hexdigest()
def send(kind,text):
 print(json.dumps([kind,text],ensure_ascii=False),flush=True)
def translate(info):
 start=time.monotonic()
 cache.mkdir(exist_ok=True,mode=0o700,parents=True)
 out=cache/key(info)
 if out.is_file() and out.stat().st_size:
  send('done',out.read_text());return 'hit'
 # 多个窗口共享一把非阻塞锁，避免并发加载模型耗尽内存。
 lock=open(cache/'.lock','a')
 try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 except BlockingIOError:
  send('error','正在翻译另一篇介绍，请稍后重试。');return 'busy'
 os.nice(8)
 os.environ.update(OPENBLAS_NUM_THREADS='1',OMP_NUM_THREADS='2',MKL_NUM_THREADS='1')
 resource.setrlimit(resource.RLIMIT_AS,(1600*1024**2,1600*1024**2))
 resource.setrlimit(resource.RLIMIT_CPU,(240,260))
 sys.path.insert(0,str(R/'deps'))
 import numpy as np,onnxruntime as ort,sentencepiece as spm
 sp=spm.SentencePieceProcessor(model_file=str(D/'source.spm'))
 vocab=json.loads((D/'vocab.json').read_text());inv={n:s for s,n in vocab.items()}
 opt=ort.SessionOptions()
 opt.intra_op_num_threads=2;opt.inter_op_num_threads=1
 opt.add_session_config_entry('session.intra_op.allow_spinning','0')
 opt.enable_cpu_mem_arena=False
 def session(name):return ort.InferenceSession(str(D/(name+'_quantized.onnx')),opt,providers=['CPUExecutionProvider'])
 enc=session('encoder_model');dec=session('decoder_model_merged')
 empty=np.empty((1,8,0,64),np.float32)
 def run(tokens):
  ids=np.array([[vocab.get(t,1) for t in tokens]+[0]],dtype=np.int64)
  m=np.ones_like(ids)
  h=enc.run(None,dict(input_ids=ids,attention_mask=m))[0]
  args={i.name:empty for i in dec.get_inputs() if i.name.startswith('past_key_values.')}
  args.update(encoder_attention_mask=m,encoder_hidden_states=h)
  seq=[];n=65000
  for step in range(min(310,len(tokens)*3+26)):
   args.update(input_ids=np.array([[n]],np.int64),use_cache_branch=np.array([step>0],np.bool_))
   res=dec.run(None,args)
   log=res[0][0,-1];log[65000]=-np.inf;log[1]=-np.inf
   if len(seq)>=5:
    for i in range(4,len(seq)):
     if seq[i-4:i]==seq[-4:]:log[seq[i]]=-np.inf
   n=int(log.argmax())
   if n==0:break
   seq.append(n)
   for i,p in enumerate(dec.get_outputs()[1:]):
    if not step or '.decoder.' in p.name:args[p.name.replace('present.','past_key_values.')]=res[i+1]
  else: raise ValueError('length')
  return ''.join(inv[i] for i in seq).replace('▁',' ').strip()
 def chunks(line):
  current=[]
  for sent in re.split(r'(?<=[.!?])\s+(?=[A-Z0-9"“])',line):
   tok=sp.encode(sent,out_type=str)
   if current and len(current)+len(tok)>85:yield current;current=[]
   while len(tok)>106:
    k=max([j for j in range(55,97) if tok[j].startswith('▁')]+[55]);yield tok[:k];tok=tok[k:]
   current.extend(tok)
  if current:yield current
 result=[]
 for para in info[2].splitlines():
  if not re.search('[a-zA-Z]{2}',para) or re.search('[一-鿿]{3}',para) or re.fullmatch(r'https?://\S+',para.strip()):result.append(para);continue
  line=''
  for group in chunks(para):
   text=run(group)
   if not text:raise ValueError('blank')
   text=subprocess.run(['/usr/bin/uconv','-x','Traditional-Simplified'],input=text,text=True,capture_output=True,check=True).stdout
   text=re.sub(r'(?<=[一-鿿]) *(,|\.|!|\?) *(?=[一-鿿]|$)',lambda m:dict(zip(',.!?','，。！？'))[m[1]],text)
   if info[0].casefold()=='brave':text=text.replace('勇敢的任务','Brave 的使命').replace('勇敢浏览器','Brave 浏览器').replace('勇敢的使命','Brave 的使命')
   line+=text
   send('part','\n'.join(result+[line]))
  result.append(line)
 text='\n'.join(result).strip()
 if not re.search('[一-鿿]',text):raise ValueError('no Chinese')
 try:
  tmp=out.with_suffix('.tmp');tmp.write_text(text);tmp.replace(out)
  entries=sorted((f for f in cache.iterdir() if len(f.name)==64),key=lambda f:f.stat().st_mtime,reverse=True)
  for old in entries[200:]:old.unlink()
 except OSError:pass
 send('done',text);return 'cold'
if __name__=='__main__':
 t=time.monotonic()
 try:
  offline();status=translate(json.load(sys.stdin))
 except Exception as e:
  if os.environ.get('MP_TEST'):raise
  send('error','未能完成离线翻译，仍可阅读原文。请稍后重试。');sys.exit(1)
 if os.environ.get('MP_TEST'):print(status,'seconds',round(time.monotonic()-t,3),'rssKiB',resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,file=sys.stderr)
