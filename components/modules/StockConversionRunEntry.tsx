"use client";
import {useRef,useState} from "react";
import {createStockConversion,updateStockConversion,getStockConversionFormula,type getStockConversion,type getConversionOptions,type listStockConversionFormulas} from "@/lib/client-actions/stock-conversions";
import {DateField} from "@/components/ui/DateField";
import {useRecoveryState} from "@/components/ui/FormRecovery";
import {ProductName} from "@/components/ui/ProductName";
import {todayISO} from "@/lib/format";
import {scaleConversion} from "@/lib/stock-conversion";

type Options=Awaited<ReturnType<typeof getConversionOptions>>;
type Detail=Awaited<ReturnType<typeof getStockConversion>>;
const field="w-full rounded border border-sand bg-white px-2 py-2 text-sm";

export function StockConversionRunEntry({options,formulas,defaults,onDone}:{options:Options;formulas:Awaited<ReturnType<typeof listStockConversionFormulas>>;defaults?:Detail;onDone:()=>void}){
 const [recipe,setRecipe]=useRecoveryState<Detail|null>("recipe",defaults??null);
 const [formulaId,setFormulaId]=useRecoveryState("formulaId",defaults?.formulaId??"");
 const [quantities,setQuantities]=useRecoveryState<string[]>("quantities",defaults?.inputs.map(row=>String(row.quantity))??[]);
 const [date,setDate]=useRecoveryState("documentDate",defaults?.documentDate??todayISO());
 const initialLocation=options.locationOptions[0]?.id??(options.canUseUnassigned?"unassigned":"");
 const [locationId,setLocationId]=useRecoveryState("locationId",defaults?defaults.locationId??"unassigned":initialLocation);
 const [destinationId,setDestinationId]=useRecoveryState("destinationLocationId",defaults?defaults.destinationLocationId??"unassigned":initialLocation);
 const [operationId]=useRecoveryState("operationId",()=>crypto.randomUUID());
 const [pending,setPending]=useState(false),[loading,setLoading]=useState(false),[error,setError]=useState("");
 const request=useRef(0),busy=useRef(false);
 async function choose(id:string){
  const version=++request.current;setFormulaId(id);setRecipe(null);setQuantities([]);setError("");setLoading(!!id);
  if(!id)return;
  try{const result=await getStockConversionFormula(id);if(version===request.current){setRecipe(result);setQuantities(result.inputs.map(row=>String(row.quantity)));}}
  catch(problem){if(version===request.current)setError(problem instanceof Error?problem.message:"Could not load this formula.");}
  finally{if(version===request.current)setLoading(false);}
 }
 function changeQuantity(index:number,value:string){
  if(!recipe)return;
  try{const scaled=scaleConversion(recipe,index,Number(value));setQuantities(scaled.inputs.map(row=>String(row.quantity)));setError("");}
  catch{setQuantities(current=>current.map((quantity,i)=>i===index?value:quantity));}
 }
 let scaled:ReturnType<typeof scaleConversion>|null=null;
 try{if(recipe&&quantities.every(quantity=>Number(quantity)>0))scaled=scaleConversion(recipe,0,Number(quantities[0]));}catch{/* Incomplete quantities are reported on submit. */}
 async function submit(event:React.FormEvent){event.preventDefault();if(busy.current)return;
  if(!recipe||!scaled){setError("Choose a formula and enter positive consumed quantities.");return;}
  if(!date||!locationId||!destinationId){setError("Choose the date and both warehouses.");return;}
  busy.current=true;setPending(true);setError("");
  const payload={companyId:recipe.companyId,channelId:recipe.channelId,documentDate:date,locationId:locationId==="unassigned"?null:locationId,destinationLocationId:destinationId==="unassigned"?null:destinationId,formulaId:(defaults?.formulaId??formulaId)||undefined,operationId,...scaled};
  try{const result=defaults?await updateStockConversion(defaults.id,{...payload,_revision:defaults._revision}):await createStockConversion(payload);if(result.error)setError(result.error);else if(result.success)onDone();}
  catch{setError("Could not store this conversion. Your input is preserved; retry the same operation.");}
  finally{busy.current=false;setPending(false);}
 }
 function warehouse(label:string,value:string,onChange:(value:string)=>void){return <label className="flex flex-col gap-1 text-sm">{label}<select aria-label={label} required value={value} onChange={event=>onChange(event.target.value)} className={field}><option value="">Choose warehouse</option>{options.canUseUnassigned&&<option value="unassigned">Unassigned</option>}{options.locationOptions.map(location=><option key={location.id} value={location.id}>{location.name}</option>)}</select></label>;}
 const itemName=(id:string)=>options.itemOptions.find(item=>item.id===id)?.name??"Unavailable product";
 const unitName=(id:string)=>options.unitOptions.find(unit=>unit.id===id)?.name??"";
 return <form onSubmit={event=>void submit(event)} className="flex flex-col gap-4"><fieldset disabled={pending} className="contents">
  {!defaults&&<label className="flex flex-col gap-1 text-sm">Formula<select aria-label="Formula" required value={formulaId} onChange={event=>void choose(event.target.value)} className={field}><option value="">Choose formula</option>{formulas.map(formula=><option key={formula.id} value={formula.id}>{formula.number}: {formula.inputs} = {formula.outputs}</option>)}</select></label>}
  <div className="grid gap-3 sm:grid-cols-3"><label className="flex flex-col gap-1 text-sm">Date<DateField aria-label="Conversion date" required value={date} onChange={setDate} className={field}/></label>{warehouse("Consumed from warehouse",locationId,setLocationId)}{warehouse("Produced into warehouse",destinationId,setDestinationId)}</div>
  {loading&&<p role="status" className="text-sm text-steel">Loading formula…</p>}
  {recipe&&<div className="overflow-x-auto"><div className="grid min-w-[560px] grid-cols-[1fr_32px_1fr] gap-3">
   <section className="space-y-2"><h3 className="text-sm font-semibold">Consumed products</h3>{recipe.inputs.map((row,index)=><label key={row.itemId} className="flex items-center justify-between gap-2 text-sm"><span className="min-w-0 flex-1"><ProductName name={itemName(row.itemId)}/><span className="block text-xs text-steel">{unitName(row.unitId)}</span></span><input aria-label={`Consumed quantity ${index+1}`} required type="number" min="0.001" step="0.001" value={quantities[index]??""} onChange={event=>changeQuantity(index,event.target.value)} className="shrink-0 rounded border border-sand bg-white px-2 py-2 text-right text-sm" style={{width:"7rem",maxWidth:"7rem"}}/></label>)}</section>
   <span aria-label="equals" className="pt-8 text-center text-2xl font-semibold">=</span>
   <section className="space-y-2"><h3 className="text-sm font-semibold">Produced products</h3>{recipe.outputs.map((row,index)=><div key={row.itemId} className="flex min-h-12 items-center justify-between gap-2 text-sm"><ProductName name={itemName(row.itemId)}/><span className="shrink-0 tabular-nums">{scaled?.outputs[index].quantity??"—"} {unitName(row.unitId)}</span></div>)}</section>
  </div></div>}
  {recipe&&recipe.inputs.length>1&&<p className="text-xs text-steel">Changing a consumed quantity scales all products using the formula.</p>}
 </fieldset>{error&&<p role="alert" className="text-sm text-error">{error}</p>}<button type="submit" disabled={pending||loading||!recipe} className="self-end rounded bg-navy-800 px-4 py-2 text-sm text-white disabled:opacity-50">{pending?"Storing…":defaults?"Save conversion":"Convert"}</button></form>;
}
