'use strict';
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const blender = process.env.BLENDER || (process.platform === 'win32'
  ? 'C:/Program Files/Blender Foundation/Blender 5.0/blender.exe' : 'blender');
if (process.argv.includes('--builder')) {
  const {geometries,shells:dest} = require('./builder.cjs');
  const out = path.resolve(__dirname,'../../../export-out/mic-hd');
  if (!process.argv.includes('--publish-only')) {
    const device = process.argv.includes('--optix') ? ['--optix'] : [];
    execFileSync(blender,['-b','--disable-autoexec','-t','6','--python-exit-code','1',
      '--python',path.join(__dirname,'builder.py'),'--',out,...device],{stdio:'inherit'});
  }
  const assets = geometries.flatMap(code=>[code+'.webp',code+'-mask.png']);
  for (const asset of assets) {
    const data = fs.readFileSync(path.join(out,asset));
    const valid = asset.endsWith('.webp')
      ? data.toString('ascii',8,12)==='WEBP' && data.readUIntLE(24,3)===639 && data.readUIntLE(27,3)===639
      : data.toString('ascii',1,4)==='PNG' && data.readUInt32BE(16)===640 && data.readUInt32BE(20)===640;
    if (!valid) throw Error('Bad render '+asset);
  }
  fs.mkdirSync(dest,{recursive:true});
  for (const asset of assets) {
    if (asset.endsWith('.webp')) fs.copyFileSync(path.join(out,asset),path.join(dest,asset));
    // lossless, a third of the png
    else execFileSync('ffmpeg',['-y','-loglevel','error','-i',path.join(out,asset),'-c:v','libwebp','-lossless','1',path.join(dest,asset.replace('.png','.webp'))]);
  }
  console.log('Published',geometries.length,'microphones with matching shell masks');
  return;
}
const imported = process.argv.includes('--sourced');
const generic = process.argv.includes('--generic');
const out = path.resolve(__dirname, '../../../export-out', imported ? 'sourced' : 'mix-product');
fs.mkdirSync(out, {recursive:true});
const images = new Map();
if (imported) {
  // Objaverse mirrors CC BY 4.0 assets. See CREDITS.md for creators and modifications.
  const files = [
    ['shure',1,'000-133/932fa222f4b14538828cac6da5747eec','99842cb4ed729d402fe378683d29bd09321f31f6458c54ab7f2e3dc68b1666ea'],
    ['quad',3,'000-150/58351abc254d406583b120d2b2eeae37','96de73836e747c4d31fe4c58d092015d9b3ec62253b158efc7284125e37b1cf7'],
    ['yeti2',5,'000-099/74fb83396bb3436fbcceb501fe8568fc','719360ef311c83b5b1907e2d34cba3cb0dd82577d7ec766f17bc4da1aee5d4c4'],
    ['seiren',6,'000-038/8adcb82be2cf47d4874e79a695cb40ad','57639c1245c2b3eb9bc308496f39c746cf6f5d01b9b8e5e2889ba54975b2e879'],
    ['snow',7,'000-069/c5e23e5c8f4547e885cc0db9a92221a0','eb9f0d6c805f77e3328afc5ffd32255d977842e38120ee940ab9b5ad8d68137d'],
    ['at2020',8,'000-106/5129df55cf16458eaf747591b009eabf','59737f8ed29dd9ee16baa588552c8fabb2e04e4559cacff0a90adc42299280e8'],
    ['mv7',9,'000-088/9813b3d51f1f4358bf24455d4eb4bdc1','d32733ee2575ec7a6da5ffafc4419e8fa62bc3110b53a386a5b6427aa3754d56'],
    ['nt1',10,'000-133/7f60562716c64d149021bf05473e7812','63c23778eca19d1aec87a2524c431525751ba6059b62acabcc98e3f2d73c98d1'],
    ['sm58',11,'000-060/89d38b9c53f8496a922ce1199ca57afc','1d627907a95121fdb2d799db189904181b0d5c929d95203ad9ed797c6801e88d'],
    ['sm57',12,'000-144/ec2dc94e022547beadee622b1ff34a5d','23f01332d3c435417fb09f94b7d0a1c8b12640046e501678292ada23c99e3a68'],
    ['samson',13,'000-089/cc059f7ae882497198f3d7ec3ddd63bb','b4103f1a1c2f42b775f478c7874d6be3b76c0bfa32fa3c2e98851cd6b11fe285'],
    ['bm800',14,'000-002/0c5388b3ed2e49f6aa760f2b6281eb21','64c9b1778efa2612e0c9d741b8d88c8eda8c0605ba4d3b3bb2d734ced64c91ec'],
  ];
  for (const [name,index,key,hash] of files) {
    const file = path.join(out,name+'.glb');
    if (!fs.existsSync(file)) {
      execFileSync('curl',['-fsSL','--retry','2','-o',file,
        'https://huggingface.co/datasets/allenai/objaverse/resolve/main/glbs/'+key+'.glb'],{stdio:'inherit'});
    }
    const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (digest !== hash) throw Error('Unexpected model file '+file);
    images.set(name,'sourced'+index);
    if (name==='mv7') images.set('mv7-stand','mv7-stand');
  }
} else {
  const prefix = generic ? 'generic' : 'blender';
  for (let i=0;i<6;i++) images.set(prefix+i,prefix+i);
}
execFileSync(blender, ['-b','--disable-autoexec','-t','6','--python-exit-code','1',
  '--python',path.join(__dirname,imported?'sourced.py':'product.py'),'--',out,...(imported ? images.keys() : generic ? ['--generic'] : [])],{stdio:'inherit'});
for (const [name,icon] of images) {
  const size = ['generic1','blender1','shure','mv7','mv7-stand'].includes(name) ? 640 : 320;
  execFileSync('ffmpeg',['-y','-loglevel','error','-i',path.join(out,name+'.png'),
    '-vf','scale='+size+':'+size+':flags=lanczos','-c:v','libwebp','-quality','94',path.join(out,icon+'.webp')],{stdio:'inherit'});
}
for (const icon of images.values()) {
  fs.copyFileSync(path.join(out,icon+'.webp'),path.join(__dirname,icon+'.webp'));
}
