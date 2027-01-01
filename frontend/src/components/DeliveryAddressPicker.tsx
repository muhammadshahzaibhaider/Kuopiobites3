"use client";
import {useEffect,useId,useMemo,useRef,useState} from "react";
import {useLang} from "@/lib/i18n";
import {composeDeliveryAddress,searchDeliveryAddresses} from "@/lib/delivery-address-search";

let publicList: Promise<string[]> | undefined;
function getPublicList(){
  if(!publicList)publicList=fetch("/api/delivery/addresses",{credentials:"omit",cache:"default"})
    .then(async res=>{
      if(!res.ok)throw new Error("address list unavailable");
      const x=await res.json();
      if(!Array.isArray(x.data)||!x.data.length||x.data.length>100000||!x.data.every((a:unknown)=>typeof a==="string"&&a.length<=200))throw new Error("invalid address list");
      return x.data as string[];
    }).catch(err=>{publicList=undefined;throw err});
  return publicList;
}
export default function DeliveryAddressPicker({address,onChange}:{address:string;onChange:(address:string)=>void}){
  const {t}=useLang();
  const id=useId(), listId=id+"-list";
  const [query,setQuery]=useState(""),[building,setBuilding]=useState(""),[unit,setUnit]=useState("");
  const [choices,setChoices]=useState<string[]>([]),[loading,setLoading]=useState(false),[failed,setFailed]=useState(false);
  const [open,setOpen]=useState(false),[active,setActive]=useState(-1);
  const lastWritten=useRef(address), alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[]);
  useEffect(()=>{
    if(address!==lastWritten.current){
      lastWritten.current=address;setQuery("");setBuilding("");setUnit("");setOpen(false);setActive(-1);
    }
  },[address]);
  const write=(value:string)=>{lastWritten.current=value;onChange(value)};
  const load=()=>{
    if(choices.length||loading)return;
    setLoading(true);setFailed(false);
    getPublicList().then(rows=>{if(alive.current)setChoices(rows)}).catch(()=>{if(alive.current)setFailed(true)}).finally(()=>{if(alive.current)setLoading(false)});
  };
  const results=useMemo(()=>searchDeliveryAddresses(choices,query),[choices,query]);
  const visible=open&&results.length>0;
  useEffect(()=>{if(visible&&active>=0)document.getElementById(id+"-opt-"+active)?.scrollIntoView({block:"nearest"})},[visible,active,id]);
  const select=(value:string)=>{
    setQuery(value);setBuilding(value);setUnit("");setOpen(false);setActive(-1);write(value);
  };
  const unitValue=building?composeDeliveryAddress(building,unit):undefined;
  const inputStyle="min-h-[44px] w-full rounded-2xl border border-cherry/20 bg-cream px-4 py-3 text-sm font-bold";
  return <div className="space-y-3">
    <div className="relative" onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node))setOpen(false)}}>
      <label htmlFor={id} className="mb-1 block text-sm font-black text-cherry">{t("order.addressSearch")}</label>
      <input id={id} type="text" role="combobox" aria-autocomplete="list" aria-expanded={visible}
        aria-controls={listId} aria-activedescendant={visible&&active>=0?id+"-opt-"+active:undefined}
        autoComplete="off" maxLength={120} className={inputStyle} placeholder={t("order.addressSearchHint")} value={query}
        onFocus={()=>{load();if(!building)setOpen(true)}} onChange={e=>{setQuery(e.target.value);setBuilding("");setUnit("");setActive(-1);setOpen(true);write("");load()}}
        onKeyDown={e=>{
          if(e.key==="Escape"){setOpen(false);setActive(-1)}
          else if(e.key==="ArrowDown"&&results.length){e.preventDefault();setOpen(true);setActive(i=>Math.min(i+1,results.length-1))}
          else if(e.key==="ArrowUp"&&results.length){e.preventDefault();setOpen(true);setActive(i=>Math.max(i-1,0))}
          else if(e.key==="Enter"&&visible&&active>=0){e.preventDefault();select(results[active])}
        }}/>
      <ul id={listId} role="listbox" hidden={!visible} aria-label={t("order.addressSuggestions")}
        className="absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-xl border border-cherry/20 bg-cream shadow-card">
        {results.map((option,i)=><li key={option} id={id+"-opt-"+i} role="option" aria-selected={active===i}
          className={"min-h-[44px] cursor-pointer px-3 py-2 text-sm font-bold "+(active===i?"bg-cherry text-cream":"text-cherry hover:bg-cream-deep")}
          onPointerDown={e=>e.preventDefault()} onClick={()=>select(option)}>{option}</li>)}
      </ul>
      <p role="status" className="mt-1 text-xs text-cherry/70">
        {loading?t("order.addressLoading"):failed?t("order.addressSearchUnavailable"):open&&query.trim().length>=2&&!results.length?t("order.addressNoMatches"):t("order.addressSearchHelp")}
      </p>
    </div>
    {building&&<div>
      <label htmlFor={id+"-unit"} className="mb-1 block text-sm font-black text-cherry">{t("order.addressUnit")}</label>
      <input id={id+"-unit"} className={inputStyle} value={unit} maxLength={20} placeholder="A 12" aria-invalid={unitValue===undefined}
        onChange={e=>{setUnit(e.target.value);write(composeDeliveryAddress(building,e.target.value)??"")}}/>
      {unitValue===undefined&&<p role="alert" className="mt-1 text-xs text-cherry-bright">{t("order.addressUnitInvalid")}</p>}
    </div>}
    <label htmlFor={id+"-manual"} className="block text-sm font-black text-cherry">{t("order.addressManual")}</label>
    <textarea id={id+"-manual"} rows={2} autoComplete="street-address" className="min-h-[64px] w-full rounded-2xl border border-cherry/20 bg-cream px-4 py-3 text-sm font-bold"
      placeholder={t("order.addressPlaceholder")} maxLength={200} value={address}
      onChange={e=>{setQuery("");setBuilding("");setUnit("");setOpen(false);write(e.target.value)}}/>
  </div>;
}
