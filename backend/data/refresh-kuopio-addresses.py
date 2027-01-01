import urllib.parse,urllib.request,json,time,unicodedata,gzip
from datetime import datetime, timezone
from pathlib import Path
BASE='https://paikkatiedot.ymparisto.fi/geoserver/ryhti_building/ogc/features/v1/collections/open_address/items'
params={'bbox':'27.30,62.65,28.00,63.03','filter-lang':'cql2-text','filter':"municipality_number='297'",'limit':'3000'}
url=BASE+'?'+urllib.parse.urlencode(params); keys=set(); rows={}; skipped=0; total=None
while url:
    if not url.startswith(BASE+'?'): raise RuntimeError('unexpected next page URL')
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url,timeout=25) as r: data=json.load(r)
            break
        except Exception:
            if attempt==2:raise
            time.sleep(2)
    if total is None: total=data['numberMatched']
    if data.get('numberMatched')!=total: raise RuntimeError('changed count during snapshot')
    for f in data['features']:
        p=f['properties']; k=p['address_key'];
        if k in keys: raise RuntimeError('duplicate address_key in pagination')
        keys.add(k)
        name=p.get('address_fin'); postal=p.get('postal_code'); geo=f.get('geometry') or {}; coords=geo.get('coordinates')
        if p.get('municipality_number')!='297' or not isinstance(name,str) or not name.strip() or not isinstance(postal,str) or len(postal)!=5 or not postal.startswith('70') or geo.get('type')!='Point' or not isinstance(coords,list) or len(coords)!=2: skipped+=1;continue
        lon,lat=coords
        if not (27.30<=lon<=28.00 and 62.65<=lat<=63.03): skipped+=1;continue
        key=unicodedata.normalize('NFC',name.strip()).replace('–','-');key=' '.join(key.split()).lower()+', '+postal+' kuopio'
        rows.setdefault(key,set()).add((round(lat,6),round(lon,6)))
    print('fetched',len(keys),'of',total,'unique buildings',len(rows),flush=True)
    url=next((link['href'] for link in data.get('links',[]) if link['rel']=='next'),None)
if len(keys)!=total: raise RuntimeError(f'incomplete: {len(keys)}/{total}')
# Store only public address/coordinates: no building identifiers or customer data.
obj={'source':f'Finnish Environment Institute (Syke), Ryhti open address data, {datetime.now(timezone.utc).date().isoformat()}, CC BY 4.0','sourceUrl':'https://ryhti.syke.fi/en/front-page/services/','bbox':[27.30,62.65,28.00,63.03],'sourceRows':len(keys),'skipped':skipped,'addresses':{k:sorted(v) for k,v in sorted(rows.items())}}
raw=json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode();print('raw bytes',len(raw),'skipped',skipped,flush=True)
with open(Path(__file__).resolve().with_name('kuopio-public-addresses.json.gz'),'wb') as f:f.write(gzip.compress(raw,compresslevel=9,mtime=0))
