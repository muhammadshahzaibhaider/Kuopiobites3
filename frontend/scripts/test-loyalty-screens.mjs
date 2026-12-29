/** Local fixture-only browser check. Run after a production build. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import next from 'next';
import { chromium } from 'playwright';
import { DEFAULT_SETTINGS } from '../src/lib/hours.ts';
const app=next({dev:false,hostname:'127.0.0.1'});await app.prepare();
const server=createServer(app.getRequestHandler());await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
try {
 const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});
 let count=2,ready=false,pending=false,requests=0;
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url());if(url.origin!==origin)return route.abort();
  if(!url.pathname.startsWith('/api/'))return route.continue();
  const send=data=>route.fulfill({json:{data}});
  switch(url.pathname){
   case '/api/settings':return send(DEFAULT_SETTINGS);
   case '/api/auth/csrf':return send({csrfToken:'a'.repeat(40)});
   case '/api/auth/session':return send({user:{id:'fixture',name:'Fixture Customer',email:'test@example.invalid',phone:'',addresses:[],favorites:[]},role:null});
   case '/api/account/streak':return send({enabled:true,target:7,count,rewardReady:ready,pendingClaim:pending?{id:'fixture',status:'pending'}:null});
   case '/api/account/streak/claim':requests++;assert.deepEqual(req.postDataJSON(),{});pending=true;return send({id:'fixture',status:'pending'});
   case '/api/store-closure':return send({until:null,serverTime:Date.now()});
   default:return send([]);
  }
 });
 await page.goto(origin+'/account');
 await page.getByText('2 of 7 stamps collected · 5 more to unlock your reward').waitFor();
 assert.equal(await page.getByPlaceholder(/what you ordered/i).count(),0);
 await page.getByRole('button',{name:'Request a stamp'}).click();
 await page.getByText('Request sent — staff will check your purchase').first().waitFor();assert.equal(requests,1);
 pending=false;ready=true;count=7;await page.reload();
 await page.getByText('Your reward is ready!').waitFor();
 assert.equal(await page.getByRole('link',{name:'Choose your food'}).getAttribute('href'),'/menu');
 assert.equal(await page.getByRole('button',{name:'Request a stamp'}).count(),0);
 await page.goto(origin+'/about');assert.equal(await page.getByText('7-order streak').count(),0);
 console.log('PASS: account progress, no-text request, pending state, ready reward and menu link, removed from contact');
} finally {await browser.close();await new Promise(r=>server.close(r));await app.close();}
