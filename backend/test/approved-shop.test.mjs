import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {expectedUnitPrice} from '../src/lib/line-pricing.ts';
import {deliveryCoverageKm,deliveryFeeFor} from '../src/delivery.ts';
import {visibleToppingOptions} from '../src/lib/v3.ts';
import {DEFAULT_SETTINGS} from '../src/lib/hours.ts';
const data=k=>JSON.parse(readFileSync(new URL('../recovery/'+k+'.json',import.meta.url)));
const prices=data('active');
const s={...DEFAULT_SETTINGS,deliveryRules:data('rules'),radiusKm:6,deliveryFee:0,toppings:prices.map(p=>p[0]),
 toppingMeta:Object.fromEntries(prices.map(([label,priceMed,pricePerhe])=>[label,{priceMed,pricePerhe}]))};
const item={id:'pizza1-12',cat:'pizza1',prices:[{label:'Med',value:10.5},{label:'Perhe',value:20}],mods:data('mods')};
const price=(label,size='Med',product=item)=>expectedUnitPrice(s,[product],{itemId:item.id,variantLabel:size,options:[],pizza:{sizeLabel:size,extras:label?[{label,count:1}]:[]}});
test('all original 0.1 km steps and two disabled zones',()=>{
 assert.equal(deliveryCoverageKm(s),20);
 assert.equal(s.deliveryRules.filter(r=>!r.active).length,2);
 for(let i=0;i<=200;i++) assert.equal(deliveryFeeFor(s,i/10,0),i<=60?0:i<=80?5:i<=100?6:i<=130?7:i<=150?8:i<=180?9:10);
});
test('Margareta allows exactly the same 22 active extras on both sizes',()=>{
 const options=visibleToppingOptions(s,item.mods[0]);
 assert.equal(options.length,22);
 assert.equal(price(),10.5); assert.equal(price(null,'Perhe'),20);
 for(const {label} of options){assert.equal(price(label),11.5);assert.equal(price(label,'Perhe'),22);}
 for(const label of ['kinkku','pekoni','pepperonil']) assert.throws(()=>price(label),/unavailable/);
});
test('a saved pizza cannot carry extras excluded by its item group',()=>{
 for(const label of ['mozzarella','edamjuusto'])assert.throws(()=>price(label),/invalidOption/);
 assert.equal(price('mozzarella','Med',{...item,mods:[]}),11.5);
});

test('delivery quote and order validation agree on prices, cutoff, outage and pickup',async t=>{
 Object.assign(process.env,{SUPABASE_URL:'http://127.0.0.1:1',SUPABASE_SERVICE_ROLE_KEY:'fixture',DELIVERY_DISTANCE_API_KEY:'fixture'});
 const row={id:item.id,category_id:item.cat,name_fi:"Margareta (tupla juusto)",price_med:10.5,price_perhe:20,mods:item.mods,lead_time_hours:null};
 t.mock.method(globalThis,'fetch',async req=>{
  const url=new URL(req.url??req);
  if(url.pathname==='/rest/v1/menu_items')return Response.json([row]);
  if(url.hostname!=='maps.googleapis.com')throw Error('unexpected fixture path');
  const dest=url.searchParams.get('destinations');
  const meters=parseInt(dest.split(' ')[1],10)*100;
  if(!meters || !dest.endsWith(', 70100 Kuopio') || dest.includes(' A 17'))return new Response(null,{status:503});
  return Response.json({status:'OK',origin_addresses:['Jalkasenkatu 7, 70820 Kuopio, Finland'],destination_addresses:[dest],rows:[{elements:[{status:'OK',distance:{value:meters}}]}]});
 });
 const {priceLines,validateOrder}=await import('../src/logic.ts');
 const lines=[{key:'pizza',itemId:item.id,variantLabel:'Perhe',qty:1,options:[],unitPrice:1,
  pizza:{sizeLabel:'Perhe',included:[],extras:[{label:'salami',count:1}]}}];
 for(const [km,fee] of [[6,0],[6.1,5],[7,5],[8.1,6],[10.1,7],[13.1,8],[15.1,9],[18.1,10],[20,10]]){
  const address='Testikatu '+Math.round(km*10)+' A 17, 70 100 Kuopio';
  const quote=await priceLines(s,lines,'delivery','en',undefined,[item],address);
  const saved=await validateOrder(s,{type:'delivery',lines,address});
  assert.equal(saved.deliveryDistanceKm,km);assert.equal(saved.deliveryFee,fee);
  assert.equal(saved.total,22+fee);assert.equal(quote.total,saved.total);
 }
 for(const [n,reason] of [[201,/deliveryRadius/],[0,/deliveryUnverified/]])
  await assert.rejects(validateOrder(s,{type:'delivery',lines,address:'Testikatu '+n+' A 17, 70100 Kuopio'}),reason);
 assert.equal((await validateOrder(s,{type:'pickup',lines})).total,22);
});

test('offline OSRM checkout verifies public building, pricing, rejection and pickup consistently', async t=>{
 const prevKey=process.env.DELIVERY_DISTANCE_API_KEY;
 const prevFallback=process.env.DELIVERY_ESTIMATE_FALLBACK;
 delete process.env.DELIVERY_DISTANCE_API_KEY;
 delete process.env.DELIVERY_ESTIMATE_FALLBACK;
 t.after(()=>{ if(prevKey===undefined)delete process.env.DELIVERY_DISTANCE_API_KEY;else process.env.DELIVERY_DISTANCE_API_KEY=prevKey;
  if(prevFallback===undefined)delete process.env.DELIVERY_ESTIMATE_FALLBACK;else process.env.DELIVERY_ESTIMATE_FALLBACK=prevFallback; });
 Object.assign(process.env,{SUPABASE_URL:'http://127.0.0.1:1',SUPABASE_SERVICE_ROLE_KEY:'fixture'});
 const row={id:item.id,category_id:item.cat,name_fi:"Margareta (tupla juusto)",price_med:10.5,price_perhe:20,mods:item.mods,lead_time_hours:null};
 t.mock.method(globalThis,'fetch',async req=>{
  const url=new URL(req.url??req);
  if(url.pathname==='/rest/v1/menu_items')return Response.json([row]);
  throw Error('Unexpected remote request in offline address mode');
 });
 const {priceLines,validateOrder}=await import('../src/logic.ts');
 const lines=[{key:'pizza',itemId:item.id,variantLabel:'Perhe',qty:1,options:[],unitPrice:1,
  pizza:{sizeLabel:'Perhe',included:[],extras:[{label:'salami',count:1}]}}];
 for(const [address,fee] of [['Nurmitie 11 D 21, 70700 Kuopio',6],['Pyörönkaari 9 A 17, 70820 Kuopio',0],['Savilahdentie 10, 70700 Kuopio',5],['Museokatu 1, 70100 Kuopio',7],['Päivärannantie 18, 70420 Kuopio',8]]){
  const quote=await priceLines(s,lines,'delivery','en',undefined,[item],address);
  const final=await validateOrder(s,{type:'delivery',lines,address});
  assert.equal(quote.deliveryFee,fee,address); assert.equal(final.deliveryFee,fee,address);
  assert.equal(quote.deliveryDistanceSource,"osrm-snapshot"); assert.equal(final.deliveryDistanceKm,quote.deliveryDistanceKm);
  assert.equal(final.total,22+fee); assert.equal(quote.total,final.total);
 }
 await assert.rejects(validateOrder(s,{type:'delivery',lines,address:'Imaginary Road 999, 70100 Kuopio'}),/deliveryUnverified/);
 await assert.rejects(validateOrder({...s,deliveryRules:[],radiusKm:6},{type:'delivery',lines,address:'Museokatu 1, 70100 Kuopio'}),/deliveryRadius/);
 assert.equal((await validateOrder(s,{type:'pickup',lines})).total,22);
});
