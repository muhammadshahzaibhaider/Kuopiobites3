import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
Object.assign(process.env,{VERCEL:'1',NODE_ENV:'test',SUPABASE_URL:'http://127.0.0.1:1',SUPABASE_SERVICE_ROLE_KEY:'fixture-only'});
const customerId='11111111-1111-4111-8111-111111111111';
let claim, lookup=true, rpcError=null, server, origin;
function replace(path, patch) { const name=require.resolve(path), real=require(path); require.cache[name]={id:name,filename:name,loaded:true,exports:{...real,...patch}}; }
replace('../src/auth.ts',{
 readAuth:(req,_res,next)=>{req.auth={sub:'staff-id',scope:'staff'};next()},
 requireStaff:()=> (req,res,next)=>{if(req.headers['x-role']!=='manager')return res.status(403).json({error:'auth.role'});req.staff={username:'manager',role:'manager'};next()},
 ensureCsrfCookie:()=>{},
});
replace('../src/security.ts',{csrfMatches:()=>true});
replace('../src/supabase.ts', {logActivity:()=>{},db:{
 from:()=>{const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:lookup?{id:customerId,name:'Fixture',email:'fixture@example.invalid'}:null,error:null})};return q},
 rpc:async(name,args)=>{assert.equal(name,'mutate_walkin_claim');claim=args.p_claim;return {error:rpcError?{message:rpcError}:null}},
}});
before(async()=>{const app=require('../src/server.ts').default;server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));origin='http://127.0.0.1:'+server.address().port});
after(async()=>{server?.closeAllConnections();if(server)await new Promise(r=>server.close(r))});
async function request(id=customerId,role='manager'){const res=await fetch(origin+'/api/customers/'+id+'/streak-claim',{method:'POST',headers:{'x-role':role}});return [res.status,await res.json()]}
test('manager creates a pending claim using the customer record',async()=>{const [status,body]=await request();assert.equal(status,201);assert.equal(body.data.status,'pending');assert.equal(claim.userId,customerId);assert.equal(claim.email,'fixture@example.invalid');assert.equal(claim.createdByStaff,'staff-id');assert.equal(claim.note,'')});
test('staff authorization and customer identity are checked',async()=>{assert.equal((await request(customerId,'kitchen'))[0],403);assert.equal((await request('bad-id'))[0],400);lookup=false;assert.equal((await request())[0],404);lookup=true});
test('duplicate and ready reward database guards reach the staff client',async()=>{for(const code of ['streak.claimPending','streak.rewardReady']){rpcError=code;const [status,body]=await request();assert.equal(status,400);assert.equal(body.error,code)}rpcError=null});
