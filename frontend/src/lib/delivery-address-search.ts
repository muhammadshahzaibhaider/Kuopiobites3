/** Only public building strings are searched; all pricing/validation stays on the API. */
export function addressSearchKey(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu,"").toLocaleLowerCase("fi-FI")
    .replace(/[^\p{L}\p{N}]+/gu," ").trim();
}
export function searchDeliveryAddresses(addresses: readonly string[], query: string, limit=8): string[] {
  const q=addressSearchKey(query);
  if(q.length<2 || q.length>120) return [];
  const tokens=q.split(" ");
  const matched: {address:string;rank:number}[]=[];
  for(const address of addresses){
    const key=addressSearchKey(address), parts=key.split(" ");
    if(!tokens.every(token=>parts.some(part=>part.startsWith(token))))continue;
    const exact=key===q || key.startsWith(q+" ");
    matched.push({address,rank:exact?0:key.startsWith(q)?1:2});
  }
  return matched.sort((a,b)=>a.rank-b.rank||a.address.localeCompare(b.address,"fi",{numeric:true})).slice(0,limit).map(x=>x.address);
}
/** Numeric alone becomes an explicit apartment label; do not change the building number. */
export function composeDeliveryAddress(building: string, apartment: string): string | undefined {
  const unit=apartment.trim();
  if(!unit)return building;
  if(!/^(?:[a-z]\s*\d{1,4}|as\.?\s*\d{1,4}|\d{1,4})$/i.test(unit))return undefined;
  const normalized=/^\d+$/.test(unit)?"as. "+unit:unit;
  return building.replace(/,\s*(?=70\d{3}\b)/," "+normalized+", ");
}
