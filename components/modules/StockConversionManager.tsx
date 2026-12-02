"use client";
import {useRef,useState} from "react";
import {useRouter} from "next/navigation";
import {getStockConversion,getStockConversionFormula,type listStockConversions,type listStockConversionFormulas,type getConversionOptions} from "@/lib/client-actions/stock-conversions";
import {ConversionEntry} from "./ConversionEntry";
import {StockConversionRunEntry} from "./StockConversionRunEntry";
import {FormRecovery} from "@/components/ui/FormRecovery";
import {Dialog} from "@/components/ui/Dialog";
import {DataTable} from "@/components/ui/DataTable";
import {PageHeader} from "@/components/ui/PageHeader";
import {useNewEntry} from "@/components/layout/KeyboardShortcuts";
import {money,formatDate} from "@/lib/format";
import type {ColumnDef} from "@/lib/table";
type Options=Awaited<ReturnType<typeof getConversionOptions>>;
type Detail=Awaited<ReturnType<typeof getStockConversion>>;
type Tab="formulas"|"conversions";
const formulaColumns:ColumnDef[]=[{key:"number",label:"Formula"},{key:"channel",label:"Channel"},{key:"inputs",label:"Consumed products"},{key:"equals",label:"",width:40,render:()=>"="},{key:"outputs",label:"Produced products"}];
const conversionColumns:ColumnDef[]=[{key:"number",label:"Number"},{key:"date",label:"Date"},{key:"channel",label:"Channel"},{key:"location",label:"Consumed from"},{key:"destination",label:"Produced into"},{key:"inputs",label:"Consumed"},{key:"outputs",label:"Produced"},{key:"cost",label:"Transferred Cost",align:"right"}];

export function StockConversionManager({rows,formulas,options}:{rows:Awaited<ReturnType<typeof listStockConversions>>;formulas:Awaited<ReturnType<typeof listStockConversionFormulas>>;options:Options}){
 const [tab,setTab]=useState<Tab>("formulas");
 const [modal,setModal]=useState<{kind:Tab;id:string}|null>(null),[detail,setDetail]=useState<Detail|null>(null),[error,setError]=useState("");
 const request=useRef(0),router=useRouter();
 function create(){request.current++;setError("");setDetail(null);setModal({kind:tab,id:"new"});}
 function close(){request.current++;setModal(null);setDetail(null);}
 useNewEntry(create);
 async function edit(id:string){
  const version=++request.current;setModal({kind:tab,id});setDetail(null);setError("");
  try{const result=await (tab==="formulas"?getStockConversionFormula(id):getStockConversion(id));if(version===request.current)setDetail(result);}
  catch(problem){if(version===request.current)setError(problem instanceof Error?problem.message:"Could not load this record.");}
 }
 function done(){close();router.refresh();}
 const formulaMode=modal?.kind==="formulas",creating=modal?.id==="new";
 const createAction=formulaMode?"stock-conversions.createStockConversionFormulas":"stock-conversions.createStockConversion";
 return <div className="flex h-full min-h-0 flex-col gap-3">
  <PageHeader title="Stock Conversions"><button type="button" onClick={create} disabled={tab==="conversions"&&!formulas.length} className="rounded bg-navy-800 px-3 py-2 text-sm text-white disabled:opacity-50">{tab==="formulas"?"New formula":"Convert"}</button></PageHeader>
  <div role="tablist" aria-label="Stock conversion sections" className="flex shrink-0 gap-2">{([['formulas','Formula'],['conversions','Conversions']] as const).map(([id,label])=><button key={id} id={`stock-${id}-tab`} role="tab" aria-controls={`stock-${id}-panel`} aria-selected={tab===id} type="button" onClick={()=>setTab(id)} className={`rounded border px-4 py-2 text-sm ${tab===id?"border-navy-800 bg-navy-800 text-white":"border-sand text-steel"}`}>{label}</button>)}</div>
  <div key={tab} id={`stock-${tab}-panel`} role="tabpanel" aria-labelledby={`stock-${tab}-tab`} className="flex min-h-0 flex-1 flex-col">
   <DataTable columns={tab==="formulas"?formulaColumns:conversionColumns} rows={tab==="formulas"?formulas:rows.map(row=>({...row,date:formatDate(row.date),cost:money(row.cost)}))} idKey="id" onRowClick={row=>void edit(String(row.id))} searchPlaceholder={tab==="formulas"?"Search formulas…":"Search conversions…"} emptyMessage={tab==="formulas"?"No conversion formulas saved yet.":"No stock conversions posted yet."}/>
  </div>
  {modal&&<Dialog title={formulaMode?(creating?"New Conversion Formulas":`Edit Formula${detail?` — ${detail.number}`:""}`):(creating?"Convert Stock":`Edit Conversion${detail?` — ${detail.number}`:""}`)} onClose={close} size="xwide">
   {error?<p role="alert" className="text-sm text-error">{error}</p>:creating||detail?<FormRecovery key={`${modal.kind}:${modal.id}`} domain="documents" id={detail?.id??(formulaMode?"stock-conversion-formula":"stock-conversion")} revision={detail?._revision??"0"} createAction={creating?createAction:undefined}>
    {formulaMode?<ConversionEntry options={options} defaults={detail??undefined} onDone={done}/>:<StockConversionRunEntry options={options} formulas={formulas} defaults={detail??undefined} onDone={done}/>}
   </FormRecovery>:<p className="text-sm text-steel">Loading…</p>}
  </Dialog>}
 </div>;
}
