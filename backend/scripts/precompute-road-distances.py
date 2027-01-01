#!/usr/bin/env python3
"""Build one-origin ODbL road distance snapshot using a local/private OSRM graph.
No user/customer addresses, public router, estimated fallback, or live DB.
"""
import argparse, base64, gzip, hashlib, json, math, pathlib, urllib.parse, urllib.request, time
def main():
 p=argparse.ArgumentParser()
 p.add_argument("--addresses",required=True)
 p.add_argument("--output",required=True)
 p.add_argument("--osm-timestamp",required=True)
 p.add_argument("--osrm-version",default="26.8.0")
 p.add_argument("--osrm",default="http://127.0.0.1:5001")
 args=p.parse_args()
 url=urllib.parse.urlsplit(args.osrm)
 if url.scheme not in ("http","https") or not url.hostname or url.username or url.password or url.query or url.fragment or url.hostname.endswith(("project-osrm.org","openstreetmap.de")):raise ValueError("Private OSRM only")
 address_bytes=pathlib.Path(args.addresses).read_bytes()
 source=json.loads(gzip.decompress(address_bytes))["addresses"]
 origin=source["jalkasenkatu 7, 70820 kuopio"][0]
 key=lambda q: f"{q[0]:.6f},{q[1]:.6f}"
 coords={key(q):q for vs in source.values() for q in vs}
 distances={}
 opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
 start=time.monotonic(); calls=0; no=0
 def resolve(batch):
  nonlocal calls,no
  points=[origin]+[coords[k] for k in batch]
  path=";".join(f"{q[1]:.6f},{q[0]:.6f}" for q in points)
  params={"sources":"0","destinations":";".join(str(i+1) for i in range(len(batch))),"annotations":"distance","radiuses":";".join("150" for _ in points)}
  uri=f"{args.osrm.rstrip('/')}/table/v1/driving/{path}?{urllib.parse.urlencode(params)}"
  calls+=1
  try:
   with opener.open(uri,timeout=15) as response: x=json.load(response)
  except urllib.error.HTTPError as exc:
   try:x=json.load(exc)
   except Exception:raise RuntimeError(f"Unexpected OSRM HTTP {exc.code}") from exc
  if x.get("code")=="NoSegment":
   if len(batch)==1:
    distances[batch[0]]=None;no+=1;return
   mid=len(batch)//2;resolve(batch[:mid]);resolve(batch[mid:]);return
  if x.get("code")!="Ok" or x.get("fallback_speed_cells"):raise RuntimeError(f"OSRM failed without an explicit no-segment response: {x.get('code')}")
  ds=x["distances"][0]; snaps=x["destinations"]; origins=x["sources"]
  if len(ds)!=len(batch) or len(snaps)!=len(batch) or len(origins)!=1 or not math.isfinite(origins[0]["distance"]) or not 0<=origins[0]["distance"]<=150:raise ValueError("Unexpected OSRM result")
  for k,d,s in zip(batch,ds,snaps):
   if d is None or not isinstance(d,(int,float)) or not math.isfinite(d) or d<0 or not isinstance(s.get("distance"),(int,float)) or not 0<=s["distance"]<=150:
    distances[k]=None;no+=1;continue
   distances[k]=math.ceil(d)
 keys=sorted(coords)
 for i in range(0,len(keys),90):
  resolve(keys[i:i+90])
  if i%1800==0:print(f"{len(distances)}/{len(keys)} points, {no} no-route, {calls} requests, {time.monotonic()-start:.1f}s",flush=True)
 if len(distances)!=len(coords):raise ValueError("incomplete coverage")
 doc={"schema":1,"license":"ODbL-1.0","attribution":"© OpenStreetMap contributors; OSRM car profile; building coordinates: Finnish Environment Institute (Syke), Ryhti open address data CC BY 4.0","osmSource":"https://download.openstreetmap.fr/extracts/europe/finland/north_savo.osm.pbf","osmTimestamp":args.osm_timestamp,"osrmVersion":args.osrm_version,"addressSnapshotSha256":hashlib.sha256(address_bytes).hexdigest(),"origin":origin,"maxSnapMetres":150,"distanceMetres":distances}
 output=pathlib.Path(args.output);output.write_text(base64.b64encode(gzip.compress(json.dumps(doc,separators=(",",":"),ensure_ascii=False,sort_keys=True).encode(),mtime=0)).decode()+"\n")
 print(f"Complete: {len(distances)} points, {no} no route, {calls} private requests, {output.stat().st_size} bytes; {time.monotonic()-start:.1f}s",flush=True)
if __name__=="__main__":main()
