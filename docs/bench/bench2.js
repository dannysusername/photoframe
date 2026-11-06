const sharp = require('sharp');
const { execFileSync } = require('child_process');
const fs = require('fs');
sharp.concurrency(2);
const FIX = '/tmp/bench/fix';
const N = parseInt(process.env.N || '10', 10);
const MOZ = process.env.MOZ === '1';

function stats(a){a=a.slice().sort((x,y)=>x-y);const s=a.reduce((p,c)=>p+c,0);
  return {mean:+(s/a.length).toFixed(1),p50:+a[Math.floor(a.length/2)].toFixed(1),max:+a[a.length-1].toFixed(1)};}

let lastBytes = 0;
async function derive(input){
  const base=()=>sharp(input,{limitInputPixels:300e6}).rotate().toColorspace('srgb').flatten({background:'#000'});
  const d=await base().resize({width:1920,height:1080,fit:'inside',withoutEnlargement:true})
    .jpeg({quality:82,chromaSubsampling:'4:2:0',mozjpeg:MOZ}).toBuffer();
  const t=await base().resize({width:400,height:400,fit:'inside',withoutEnlargement:true})
    .jpeg({quality:70,chromaSubsampling:'4:2:0',mozjpeg:MOZ}).toBuffer();
  lastBytes = d.length;
  return d.length+t.length;
}
async function timeIt(label, fn){
  await fn();
  const times=[];
  for(let i=0;i<N;i++){const t0=process.hrtime.bigint();await fn();times.push(Number(process.hrtime.bigint()-t0)/1e6);}
  console.log(label.padEnd(30), JSON.stringify(stats(times)), 'derived='+(lastBytes/1024).toFixed(0)+'KB');
}
(async()=>{
  console.log('sharp', require('sharp/package.json').version, 'libvips', sharp.versions.vips, 'mozjpeg='+MOZ);
  await timeIt('12MP JPEG (ms)', ()=>derive(FIX+'/large-12mp.jpg'));
  await timeIt('24MP JPEG (ms)', ()=>derive(FIX+'/huge-24mp.jpg'));
  if (process.env.HEIC_MODE === 'shim') {
    await timeIt('HEIC via heif-convert (ms)', async ()=>{
      const tmp='/tmp/bench/h'+process.pid+'.png';
      execFileSync('heif-convert',[FIX+'/landscape.heic',tmp],{stdio:'ignore'});
      const r=await derive(tmp); fs.rmSync(tmp,{force:true}); return r;
    });
  } else {
    try { await timeIt('HEIC native (ms)', ()=>derive(FIX+'/landscape.heic')); }
    catch(e){ console.log('HEIC native: FAILED'); }
  }
})();
