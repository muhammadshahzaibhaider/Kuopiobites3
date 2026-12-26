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
