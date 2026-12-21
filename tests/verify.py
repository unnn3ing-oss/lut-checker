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
