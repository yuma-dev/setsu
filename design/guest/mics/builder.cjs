'use strict';
const fs = require('node:fs');
const path = require('node:path');
const config = require('../../../src/renderer/mix/micBuilder.json');

// Three geometry digits followed by a hexadecimal palette index or #rrggbb.
const geometries = ['body','head','mount'].reduce((prefixes,axis) =>
  prefixes.flatMap(prefix => config[axis].map((_,i)=>prefix+i)), ['']);
const valid = new Set(geometries);
// the app ships these, the studio reads the same files
const shells = path.join(__dirname,'../../../src/renderer/public/mics/shells');
const cache = new Map();

function finish(code) {
  const token = code.slice(3);
  if (/^#[0-9a-f]{6}$/i.test(token)) return {name:token,color:token};
  if (!/^[0-9a-f]$/.test(token)) throw new RangeError('Unknown finish');
  const index = parseInt(token,16);
  return {name:config.finish[index],color:config.swatches[index]};
}

// Remap the midtones of the neutral Cycles shell, keeping shadows and
// highlights. The antialiased matte excludes the grille, controls and stand.
function tintChannels(hex) {
  return ['R','G','B'].map((channel,i)=>{
    const tone = parseInt(hex.slice(1+i*2,3+i*2),16)/255;
    const curve = [0,tone*.42,tone,tone+(1-tone)*.39,1];
    return `<feFunc${channel} type="table" tableValues="${curve.join(' ')}"/>`;
  }).join('');
}
function image(code) {
  if (cache.has(code)) return cache.get(code);
  const key = code.slice(0,3);
  if (!valid.has(key)) throw new RangeError('Unknown mic variant');
  const {color} = finish(code);
  const read = suffix => fs.readFileSync(path.join(shells,key+suffix)).toString('base64');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="640" height="640" viewBox="0 0 640 640">
    <defs>
      <image id="base" width="640" height="640" xlink:href="data:image/avif;base64,${read('.avif')}"/>
      <mask id="shell" maskUnits="userSpaceOnUse" x="0" y="0" width="640" height="640">
        <image width="640" height="640" xlink:href="data:image/webp;base64,${read('-mask.webp')}"/>
      </mask>
      <filter id="paint" color-interpolation-filters="sRGB">
        <feComponentTransfer>${tintChannels(color)}</feComponentTransfer>
      </filter>
    </defs>
    <use xlink:href="#base"/>
    <use xlink:href="#base" filter="url(#paint)" mask="url(#shell)"/>
  </svg>`;
  const src = 'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64');
  if (cache.size>=64) cache.delete(cache.keys().next().value);
  cache.set(code,src);
  return src;
}
module.exports = {geometries, shells, builder:{...config,image,finishInfo:finish}};
