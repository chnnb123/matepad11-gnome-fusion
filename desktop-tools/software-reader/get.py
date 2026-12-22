import pathlib,hashlib,sys,subprocess,concurrent.futures,os,zipfile
r=pathlib.Path(os.environ["root"])
w=pathlib.Path(os.environ["work"])
pk=[["https://files.pythonhosted.org/packages/03/79/36f910cd9fc96b444b0e728bba14607016079786adf032dae61f7c63b4aa/onnxruntime-1.22.0-cp312-cp312-manylinux_2_27_aarch64.manylinux_2_28_aarch64.whl","c8601128eaef79b636152aea76ae6981b7c9fc81a618f584c15d78d42b310f1c"],["https://files.pythonhosted.org/packages/89/fa/d3d5ebcba3cb9e6d3775a096251860c41a6bc53a1b9461151df83fe93255/sentencepiece-0.2.1-cp312-cp312-manylinux_2_27_aarch64.manylinux_2_28_aarch64.whl","99f955df238021bf11f0fc37cdb54fd5e5b5f7fd30ecc3d93fb48b6815437167"]]
assets=[["onnx/decoder_model_merged_quantized.onnx","023be4f841f4c47cd65fffcbaa81c0d99d7f7e0138f7ba0e03fa220a4e688aff"],["onnx/encoder_model_quantized.onnx","d3b7912bf6a9bd27e4c074c2df91d4ff3d5b4bc5f7f6c8d7cc9c805c98fbafee"],["config.json","787a84798a695a75720fa01ad2881c8d193c45f2"],["source.spm","3f695c68a3aeb685ded9a5db0865af02c986bebf"],["target.spm","e19744e15a0f53b209fa40dbdc9e7fc4e96771cd"],["vocab.json","af0681e0cede876abeea5955e449a81c10e1b4bc"]]
# 模型和依赖需另行下载。小文件按 Git 对象校验，其余按 SHA256 校验。
def download(pair):
 path,digest=pair
 pkg=path.startswith("https:")
 dest=(w if pkg else r/"model")/path.split('/')[-1]
 if pkg:urls=[path,path.replace('files.pythonhosted.org','pypi.tuna.tsinghua.edu.cn')]
 else:urls=['https://'+host+'/Xenova/opus-mt-en-zh/resolve/046f55aec303cdee3e0318604406d4df20f1e8ea/'+path for host in ('hf-mirror.com','huggingface.co')]
 def valid():
  if not dest.exists():return False
  b=dest.read_bytes()
  return (hashlib.sha256(b).hexdigest() if len(digest)==64 else hashlib.sha1(('blob %d\0'%len(b)).encode()+b).hexdigest())==digest
 for u in urls:
  if valid():break
  subprocess.run(['curl','-qfsSL','--proto','=https','--proto-redir','=https','--connect-timeout','8','--max-time','165','--retry','1','-o',str(dest),u])
 if not valid():print('FAILED',dest.name,flush=True);return
 print('Verified',dest.name,flush=True)
 if pkg:
  with zipfile.ZipFile(dest) as z:
   assert all('..' not in x.split('/') and not x.startswith('/') for x in z.namelist())
   z.extractall(r/'deps')
with concurrent.futures.ThreadPoolExecutor(4) as pool:list(pool.map(download,pk+assets))
