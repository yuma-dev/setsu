const test = require('node:test');
const assert = require('node:assert/strict');
const {library,search} = require('./library.cjs');
const {createMixer} = require('../mix.cjs');

test('search preserves variant distinctions and labels family suggestions',()=>{
  for (const [q,label] of [['MV7+','Broadcast'],['Fifine A6V','RGB desk'],['Wave 3','Flat grille'],['AT2020USB+','Condenser']]) {
    const hit = search(q)[0];
    assert.equal(hit.name,label);
    assert.equal(hit.source,'Generic');
  }
  assert.equal(search('rode nt1-a')[0].name,'RØDE NT1-A');
  assert.equal(search('Shure MV7')[0].source,'Sourced');
  assert.deepEqual(search('nonexistent'),[]);
});

test('each library icon appears in exactly one bank and has a WebP',()=>{
  const {studio,connect}=createMixer();
  let rows=[];
  const session=connect((event,data)=>{if(event==='channels') rows=data;});
  try {
    const seen=[];
    for (let bank=0;bank<3;bank++){
      studio.show('Library',bank);
      assert.equal(rows.length,6);
      for(const row of rows){
        seen.push(row.name);
        assert.match(studio.sets.Library[row.name],/^data:image\/webp;base64,UklGR/);
      }
    }
    assert.equal(new Set(seen).size,18);
    assert.deepEqual(seen,library.map(m=>m.name));
  } finally {session.close();}
});

test('every builder geometry has a unique 640px transparent shell and matching matte',()=>{
  const fs = require('node:fs');
  const path = require('node:path');
  const {builder,geometries,shells} = require('./builder.cjs');
  assert.equal(geometries.length,210);
  const pictures = new Set();
  for(const key of geometries){
    const read = suffix => fs.readFileSync(path.join(shells,key+suffix));
    const data = read('.avif');
    assert.equal(data.toString('ascii',4,12),'ftypavif');
    // the alpha plane is an item of its own
    assert.ok(data.includes('urn:mpeg:mpegB:cicp:systems:auxiliary:alpha'));
    const ispe = data.indexOf('ispe')+8;
    assert.deepEqual([data.readUInt32BE(ispe),data.readUInt32BE(ispe+4)],[640,640]);
    pictures.add(data.toString('base64'));
    for(const suffix of ['-mask.webp','-light.webp']) assert.equal(read(suffix).toString('ascii',8,12),'WEBP');
  }
  assert.equal(pictures.size,geometries.length);
  for(const code of Object.values(builder.presets)) assert.ok(builder.image(code));
  assert.equal(builder.finish.length,16);
  assert.equal(builder.swatches.length,16);
  assert.equal(builder.finishInfo('223a').name,'Mint');
  const svg = Buffer.from(builder.image('223#123abc').split(',')[1],'base64').toString();
  assert.match(svg,/data:image\/avif;base64/);
  for(const code of ['9999','223x','223#123']) assert.throws(()=>builder.image(code),RangeError);
});

test('both sourced MV7 mounts are available with hanging first',()=>{
  const {studio} = createMixer();
  const matches = studio.search('Shure MV7').filter(m=>m.source!=='Generic');
  assert.deepEqual(matches.map(m=>m.source),['Hanging','Upright']);
  const icons=matches.map(m=>studio.sets.Library[m.name]);
  assert.ok(icons.every(Boolean));
  assert.notEqual(icons[0],icons[1]);
});
