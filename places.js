import catalog from './data/destinations.json' with {type:'json'};
import records from './data/trips.json' with {type:'json'};

export const labelSize = {min:60,max:150,initial:93};
export const placeLabel = p => p.region && p.region!=='中国' ? p.region+'·'+p.name : p.name;
export const tripName = trip => trip.places.map(id=>placeLabel(places[id])).join(' · ');
export const replayStops = trip => trip.entries.flatMap(record=>record.places);

const visited = new Set(records.flatMap(record=>record.places));
const destinations = catalog.map(place=>({
  ...place, bubble:place.bubble ?? [1,-9],
  items:(place.items.length ? place.items : [{name:place.name,art:'place-mark.svg'}]).map(item=>({
    ...item,id:item.id ?? item.art.split('/').pop().split('.')[0],
  })),
}));
export const wishPlaces = destinations.filter(place=>!visited.has(place.id));
export const places = Object.fromEntries(destinations.filter(place=>visited.has(place.id)).map(place=>[place.id,place]));

const months = new Map();
export const albums = Object.create(null);
for (const record of [...records].sort((a,b)=>a.year-b.year || a.month-b.month)) {
  const key = record.year+'-'+record.month;
  if(!months.has(key))months.set(key,{year:record.year,month:record.month+'月',places:[],entries:[]});
  const month=months.get(key);
  month.entries.push(record);
  for(const place of record.places){
    if(!places[place])throw Error('未知地点 '+place+'，请检查旅行 '+record.id);
    if(!month.places.includes(place))month.places.push(place);
    albums[record.id+'--'+place]=record;
  }
}
export const trips=Array.from(months.values());
