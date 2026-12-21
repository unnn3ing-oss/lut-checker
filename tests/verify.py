import PyOpenColorIO as ocio, tempfile,subprocess,json,sys
from pathlib import Path
HERE=Path(__file__).resolve().parent
with tempfile.TemporaryDirectory() as d:
 subprocess.run(['node',str(HERE/'test.cjs'),d],check=True)
 for n in (65,33):
  path=f'{d}/{n}'
  ft=ocio.FileTransform(src=path+'.cube',interpolation=ocio.INTERP_TETRAHEDRAL)
  cpu=ocio.Config.CreateRaw().getProcessor(ft).getDefaultCPUProcessor()
  error=max(abs(x-y) for row in json.load(open(path+'.json')) for x,y in zip(cpu.applyRGB(row[:3]),row[3:]))
  print(ocio.__version__,n,error)
  assert error<1e-5
  img=json.load(open(f'{d}/img{n}.json'))
  bad=worst=0
  px=img['in']
  for i in range(0,len(px),4):
   want=cpu.applyRGB([px[i]/255,px[i+1]/255,px[i+2]/255])
   for c in range(3):
    w=min(255,max(0,round(want[c]*255)))  # ties are measure-zero for non-dyadic values
    diff=abs(w-img["out"][i+c]);worst=max(worst,diff);bad+=diff>0
   assert px[i+3]==img['out'][i+3]
  print('image',n,'max code diff',worst,'mismatched channels',bad,'of',len(px)//4*3)
  assert worst<=1 and bad<=0.01*(len(px)//4*3)
