'use strict';
// Each row represents one distinct illustration. Example devices for a generic
// family are search hints only and never assert a verified hardware match.
const models = [
  ['Shure SM7B',1], ['Shure MV7',9], ['QuadCast S',3,'HyperX QuadCast S'],
  ['Blue Yeti',5,'Logitech G Yeti'], ['Razer Seiren X',6], ['Blue Snowball',7],
  ['AT2020',8,'Audio-Technica AT2020'], ['RØDE NT1-A',10], ['Samson C01 Pro',13],
  ['BM-800',14], ['Shure SM57',12], ['Shure SM58',11],
];
const families = [
  ['RGB desk', 'Fifine A6V', 'Fifine A8', 'HyperX QuadCast', 'HyperX QuadCast 2'],
  ['Broadcast', 'Shure SM7dB', 'Shure MV7+', 'RØDE PodMic', 'RØDE Procaster', 'Fifine AM8', 'Fifine K688'],
  ['Condenser', 'AT2020USB+', 'RØDE NT1', 'Fifine K669B', 'RØDE NT-USB'],
  ['Compact USB', 'Razer Seiren Mini', 'HyperX SoloCast', 'Blue Yeti Nano', 'Razer Seiren V3 Mini'],
  ['Handheld', 'Shure Beta 58A', 'Sennheiser e835'],
  ['Flat grille', 'Elgato Wave:3', 'Elgato Wave:1', 'Elgato Wave DX'],
];
const library = [
  ...models.map(([name,index,alias]) => ({name,index,source:'Sourced',terms:alias?[alias]:[]})),
  ...families.map(([name,...terms],index) => ({name,index,source:'Generic',terms})),
];

function normalize(value) {
  return value.toLowerCase().replaceAll('ø','o').replaceAll('+','plus').replace(/[^a-z0-9]/g,'');
}

function search(query) {
  const q = normalize(query);
  const hits = [];
  for (const {name,source,terms} of library) {
    const labels = [name,...terms];
    const exact = labels.find(s=>normalize(s)===q);
    const match = exact || labels.find(s=>normalize(s).includes(q));
    if (match) hits.push({name,source,match,exact:!!exact});
  }
  return hits.sort((a,b)=>Number(b.exact)-Number(a.exact));
}
module.exports = {library,search};
