const fs=require('fs'),path=require('path'),assert=require('node:assert/strict')
const html=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8')
new Function(html.split('<script>')[1].split('</script>')[0])
const {parse,convert,example,sample,sampleInto,shrink,applyImage,diffStats}=new Function(html.split('type="text/plain">')[1].split('</script>')[0]+';return {parse,convert,example,sample,sampleInto,shrink,applyImage,diffStats}')()
// frozen copy of the pre-refactor allocating sampler: independent reference for sampleInto
function referenceSample(d,n,r,g,b){
 const p=[r,g,b].map(v=>v*(n-1)), base=p.map(v=>Math.min(n-2,Math.floor(v)))
 const f=p.map((v,i)=>v-base[i]),step=[3,3*n,3*n*n]
 let [i,j,k]=[0,1,2].sort((a,b)=>f[b]-f[a])
 let a=3*(base[0]+n*(base[1]+n*base[2])),h=a+step[i],l=h+step[j],m=l+step[k]
 return [0,1,2].map(c=>d[a+c]*(1-f[i])+d[h+c]*(f[i]-f[j])+d[l+c]*(f[j]-f[k])+d[m+c]*f[k])
}
function identityLut(n){
 const d=new Float64Array(3*n**3)
 for(let b=0;b<n;b++)for(let g=0;g<n;g++)for(let r=0;r<n;r++){const i=3*(r+n*(g+n*b));d[i]=r/(n-1);d[i+1]=g/(n-1);d[i+2]=b/(n-1)}
 return d
}
function rampImage(count){
 const px=new Uint8ClampedArray(count*4)
 for(let i=0;i<count;i++)px.set([i%256,(i*7)%256,(i*13)%256,(i*5)%256],i*4)
 return px
}
function checkApplyImage(){
 const img=rampImage(4096),copy=img.slice()
 for(const n of [17,33,65])assert.deepEqual(applyImage(identityLut(n),n,img),img,'identity '+n)
 assert.deepEqual(img,copy,'input must not be modified')
 const swap=new Float64Array(3*17**3)
 for(let b=0;b<17;b++)for(let g=0;g<17;g++)for(let r=0;r<17;r++){const i=3*(r+17*(g+17*b));swap.set([g/16,b/16,r/16],i)}
 assert.deepEqual(Array.from(applyImage(swap,17,new Uint8ClampedArray([10,20,30,255,0,0,0,77,255,128,0,0]))),[20,30,10,255,0,0,0,77,128,0,255,0])
 const half=new Float64Array(3*17**3).fill(0.5)
 assert.deepEqual(Array.from(applyImage(half,17,new Uint8ClampedArray([1,2,3,0]))),[128,128,128,0],'alpha 0 kept, rgb still processed')
}
function checkDiffStats(){
 const mk=()=>new Uint8ClampedArray(400)
 assert.deepEqual(diffStats(mk(),mk()),{pixels:100,max:0,p99:0,ge1:0})
 let b=mk();b[4*5+1]=3;b[4*5+3]=200
 assert.deepEqual(diffStats(mk(),b),{pixels:100,max:3,p99:0,ge1:0.01})
 b[4*9+2]=3
 assert.deepEqual(diffStats(mk(),b),{pixels:100,max:3,p99:3,ge1:0.02})
}
function checkSampleInto(d,n){
 const out=new Float64Array(3),pts=[]
 for(let i=0;i<5000;i++)pts.push([(i*17%509)/508,(i*43%503)/502,(i*59%499)/498])
 for(const r of [0,.5,1])for(const g of [0,.5,1])for(const b of [0,.5,1])pts.push([r,g,b])
 for(let i=0;i<200;i++){const t=(i*37%101)/100,u=(i*61%103)/102;pts.push([t,t,u],[t,u,t],[u,t,t])}
 for(const p of pts){
  assert.equal(sampleInto(d,n,p[0],p[1],p[2],out),out)
  assert.deepEqual(Array.from(out),referenceSample(d,n,...p))
 }
}
let src=example(), a=parse(src).data
for(let text of [src+'\n1 2 3',src.slice(0,src.lastIndexOf('\n')),src.replace('0 0 0','0 NaN 0'),'LUT_1D_SIZE 17\n'+src,'DOMAIN_MAX 2 1 1\n'+src,src+'\nTITLE "x"'])assert.throws(()=>parse(text))
assert.equal(parse(src.replace('0 0 0','-1 0 0')).bad,1)
let {cube,stats}=convert(a)
console.log(stats)
let b=parse(cube).data
assert(Math.abs(stats.peak-(1/8-Math.sqrt(1/32)/2))<1e-9)
assert.deepEqual(sample(b,33,1,.5,0),[1,.5,0])
checkSampleInto(a,65);checkSampleInto(b,33)
checkApplyImage();checkDiffStats()
assert.equal(shrink(a).cube,cube)
assert.equal(typeof shrink(a).roundtrip,'number')
let dir=process.argv[2]
for(let i=0;i<a.length;i++)a[i]=((i*137)%991)/990
src="LUT_3D_SIZE 65\n"+Array.from({length:65**3},(_,i)=>a.slice(i*3,i*3+3).join(" ")).join("\n")
cube=convert(a).cube;b=parse(cube).data
checkSampleInto(a,65);checkSampleInto(b,33)
for(let [n,data] of [[65,a],[33,b]]){
 fs.writeFileSync(dir+'/'+n+'.cube',n===65?src:cube)
 let rows=[]
 for(let i=0;i<2000;i++){
 let p=[(i*17%509)/508,(i*43%503)/502,(i*59%499)/498]
 rows.push([...p,...sample(data,n,...p)])
 }
 fs.writeFileSync(dir+'/'+n+'.json',JSON.stringify(rows))
 {const px=rampImage(2000);for(let i=0;i<px.length;i+=4)px[i+1]=(i*31+7)%256;fs.writeFileSync(dir+'/img'+n+'.json',JSON.stringify({in:Array.from(px),out:Array.from(applyImage(data,n,px))}))}
}
for(let i=0;i<a.length;i++)a[i]=(Math.floor(i/3/65**(i%3))%65)/64
assert(convert(a).stats.peak<1e-14)
a[3]=1
assert(convert(a).stats.peak>.98)
// worker protocol (core's onmessage, with postMessage mocked)
;(async()=>{
 const msgs=[]
 globalThis.postMessage=m=>msgs.push(m)
 const run=async d=>{msgs.length=0;await globalThis.onmessage({data:d});assert.equal(msgs.length,1);return msgs[0]}
 const demo=parse(example()).data
 const img=rampImage(64*48)
 const frame=()=>({width:64,height:48,buffer:img.buffer.slice(0)})
 let r=await run({op:'check',file:null})
 assert.equal(r.info.n,65);assert.equal(typeof r.cube,'string');assert.equal(r.stats.count,537793)
 r=await run({op:'preview',file:null,image:frame()})
 assert.equal(r.op,'preview');assert.equal(r.n,65)
 assert.deepEqual(new Uint8ClampedArray(r.graded),applyImage(demo,65,img))
 assert.deepEqual(new Uint8ClampedArray(r.graded33),applyImage(shrink(demo).dest,33,img))
 assert.deepEqual(r.diff,diffStats(new Uint8ClampedArray(r.graded),new Uint8ClampedArray(r.graded33)))
 assert.equal(r.diff.pixels,3072)
 const cube33=shrink(demo).cube
 r=await run({op:'preview',file:new File([cube33],'x.cube'),image:frame()})
 assert.equal(r.n,33);assert.equal(r.graded.byteLength,64*48*4)
 assert.equal(r.graded33,undefined);assert.equal(r.diff,undefined)
 r=await run({op:'preview',file:new File([example().replace('0 0 0','-1 0 0')],'bad.cube'),image:frame()})
 assert.equal(r.error,'此 LUT 輸出超出 0–1，已停止預覽')
 r=await run({op:'preview',file:null,image:{width:64,height:48,buffer:new ArrayBuffer(100)}})
 assert.equal(r.error,'照片資料不完整')
 console.log('worker protocol ok')
})().catch(e=>{console.error(e);process.exit(1)})
