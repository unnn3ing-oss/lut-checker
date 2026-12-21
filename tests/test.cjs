const fs=require('fs'),path=require('path'),assert=require('node:assert/strict')
const html=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8')
new Function(html.split('<script>')[1].split('</script>')[0])
const {parse,convert,example,sample}=new Function(html.split('type="text/plain">')[1].split('</script>')[0]+';return {parse,convert,example,sample}')()
let src=example(), a=parse(src).data
for(let text of [src+'\n1 2 3',src.slice(0,src.lastIndexOf('\n')),src.replace('0 0 0','0 NaN 0'),'LUT_1D_SIZE 17\n'+src,'DOMAIN_MAX 2 1 1\n'+src,src+'\nTITLE "x"'])assert.throws(()=>parse(text))
assert.equal(parse(src.replace('0 0 0','-1 0 0')).bad,1)
let {cube,stats}=convert(a)
console.log(stats)
let b=parse(cube).data
assert(Math.abs(stats.peak-(1/8-Math.sqrt(1/32)/2))<1e-9)
assert.deepEqual(sample(b,33,1,.5,0),[1,.5,0])
let dir=process.argv[2]
for(let i=0;i<a.length;i++)a[i]=((i*137)%991)/990
src="LUT_3D_SIZE 65\n"+Array.from({length:65**3},(_,i)=>a.slice(i*3,i*3+3).join(" ")).join("\n")
cube=convert(a).cube;b=parse(cube).data
for(let [n,data] of [[65,a],[33,b]]){
 fs.writeFileSync(dir+'/'+n+'.cube',n===65?src:cube)
 let rows=[]
 for(let i=0;i<2000;i++){
 let p=[(i*17%509)/508,(i*43%503)/502,(i*59%499)/498]
 rows.push([...p,...sample(data,n,...p)])
 }
 fs.writeFileSync(dir+'/'+n+'.json',JSON.stringify(rows))
}
for(let i=0;i<a.length;i++)a[i]=(Math.floor(i/3/65**(i%3))%65)/64
assert(convert(a).stats.peak<1e-14)
a[3]=1
assert(convert(a).stats.peak>.98)
