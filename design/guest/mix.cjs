'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { builder } = require('./mics/builder.cjs');
const { library, search } = require('./mics/library.cjs');
const models = ['Fifine A6V', 'Shure SM7B', 'Seiren Mini', 'QuadCast', 'Wave:3', 'Blue Yeti'];
const lines = [
  'M12 3h8q3 0 3 3v12H9V6q0-3 3-3ZM6 15v5h20v-5M16 20v4m-9 5 9-5 9 5m-9-5v5M12 8h8m-8 4h8',
  'M5 6q4-5 9-1l8 7-10 11-8-7Q0 12 5 6Zm8 16 6 5 9-10-6-5M16 8l5-5 8 7-3 4M10 20l9-10',
  'M8 11a8 8 0 0 1 16 0v3a8 8 0 0 1-16 0ZM8 12h16M16 22v6m-7 0h14',
  'M10 18V7a6 6 0 0 1 12 0v11a6 6 0 0 1-12 0ZM6 12v5a10 10 0 0 0 20 0v-5M10 12l12 6m-12 0 12-6m-6 15v3m-6 0h12',
  'M11 3h10q2 0 2 2v15q0 2-2 2H11q-2 0-2-2V5q0-2 2-2ZM9 14h14M5 13v8q0 5 5 5h12q5 0 5-5v-8M16 26v4m-6 0h12M16 18h.1',
  'M9 10a7 7 0 0 1 14 0v8a7 7 0 0 1-14 0ZM9 10h14M5 15v7q0 6 6 6h10q6 0 6-6v-7M16 15h.1M16 20h.1M8 30h16',
];
function artwork(style, i) {
  if (style === 'Outline') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-3 -3 38 38"><path d="${lines[i]}" stroke="#e1caff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`;
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }
  return 'data:image/webp;base64,' + fs.readFileSync(path.join(__dirname, 'mics', style.toLowerCase()+i+'.webp')).toString('base64');
}

exports.createMixer = () => {
  let refresh;
  const studio = {
    style: 'Current',
    search(query) {
      return search(query).flatMap(hit => hit.name === 'Shure MV7' ?
        [{...hit,source:'Hanging'},{...hit,name:'MV7 upright',match:'MV7 upright',source:'Upright'}] : [hit]);
    },
    builder,
    bank: 0,
    get sets() {
      const sets = Object.fromEntries(['Product','Blender','Clay','Facet','Outline'].map(style =>
        [style, Object.fromEntries(models.map((name,i) => [name,artwork(style,i)]))]));
      sets.Sourced = Object.fromEntries([1,3,5].map(i => [models[i],artwork('Sourced',i)]));
      sets.Library = Object.fromEntries(library.map(({name,index,source})=>[name,artwork(source,index)]));
      sets.Library['MV7 upright'] = artwork('mv7-stand','');
      sets.Builder = Object.fromEntries(Object.entries(builder.presets).map(([name,code])=>[name,builder.image(code)]));
      Object.defineProperty(this,'sets',{value:sets});
      return sets;
    },
    show(style,bank=0) {
      this.bank = bank;
      this.style = style;
      refresh?.();
    },
  };
  function connect(emit) {
    const mixes = ['Personal Mix','Stream Mix','Microphone FX','TV ONLY','Voice Chat Normalized']
      .map((name,i) => ({id:'bus'+i, name, level:[.82,.74,.92,.6,.7][i], isMuted:false}));
    let channels;
    function reset() {
      const current = studio.style === 'Current';
      const paired = studio.style === 'Sourced';
      const group = studio.style === 'Library' ? library.slice(studio.bank*6,studio.bank*6+6) : null;
      const names = studio.style === 'Builder' ? Object.keys(builder.presets) : group ? group.map(m=>m.name) : paired ? Object.keys(studio.sets.Sourced).flatMap(name => [name,name]) :
        current ? ['Elgato Wave:3','Arctis Headset','System','Music','Voice Chat','Effects'] : models;
      channels = names.map((name,i) => ({
        previewLabel: name === 'Shure MV7' ? 'Hanging' : group?.[i].source,
        previewStyle: paired ? (i%2 ? 'Sourced' : 'Product') : undefined,
        id:'preview-'+studio.style+'-'+studio.bank+'-'+i, name, type:!current || i<2 ? 'Hardware':'Virtual',
        apps:current ? [[],[],['Brave'],['Spotify'],['Discord'],['Steam']][i] : [],
        rack:i===0 ? ['Noise gate','Compressor']:[], level:[.82,.64,.92,.45,.73,.56][i], isMuted:false,
        mixes:mixes.filter((_,j)=>j!==2 || i<2).map((m,j)=>({...m,level:.9-.07*i,isMuted:(i+j)%4===3})),
      }));
      emit('mixes',mixes.slice());
      emit('channels',channels.slice());
    }
    reset();
    refresh=reset;
    const timer=setInterval(()=>emit('levelMeterChanged',{channels:channels.map((c,i)=>({
      id:c.id, levelLeftPercentage:c.level*.73, levelRightPercentage:c.level*(i%2?.61:.82)
    }))}),500);
    return {
      edit(id,patch,bus,master) {
        const list=master?mixes:channels;
        const i=list.findIndex(v=>v.id===id);
        if(i<0) return;
        const row=list[i];
        list[i]=bus ? {...row,mixes:row.mixes.map(m=>m.id===bus?{...m,...patch}:m)} : {...row,...patch};
        emit(master?'mixChanged':'channelChanged',list[i]);
      },
      close(){ clearInterval(timer); refresh=undefined; },
    };
  }
  return {studio,connect};
};
