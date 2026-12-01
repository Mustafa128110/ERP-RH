"use client";
import {useRef,useState} from "react";
import {useRouter} from "next/navigation";
import {getStockConversion,createStockConversion,type listStockConversions,type getConversionOptions} from "@/lib/client-actions/stock-conversions";
import {ConversionEntry} from "./ConversionEntry";
import {FormRecovery} from "@/components/ui/FormRecovery";
import {Dialog} from "@/components/ui/Dialog";
import {DateField} from "@/components/ui/DateField";
import {DataTable} from "@/components/ui/DataTable";
import {PageHeader} from "@/components/ui/PageHeader";
import {useNewEntry} from "@/components/layout/KeyboardShortcuts";
import {money,formatDate,todayISO} from "@/lib/format";
import type {ColumnDef} from "@/lib/table";
type Options=Awaited<ReturnType<typeof getConversionOptions>>;
type Detail=Awaited<ReturnType<typeof getStockConversion>>;
const columns:ColumnDef[]=[{key:"number",label:"Number"},{key:"date",label:"Date"},{key:"channel",label:"Channel"},{key:"location",label:"Warehouse"},{key:"inputs",label:"Consumed"},{key:"outputs",label:"Produced"},{key:"cost",label:"Transferred Cost",align:"right"},{key:"note",label:"Note"}];
function ConvertAgain({id,number,onEdit,onDone}:{id:string;number:string;onEdit:()=>void;onDone:()=>void}){
 const [date,setDate]=useState(todayISO),[pending,setPending]=useState(false),[message,setMessage]=useState("");
 const busy=useRef(false),operationId=useRef<string|null>(null);
 async function convert(){
  if(busy.current)return;
  if(!date){setMessage("Choose a conversion date.");return;}
  busy.current=true;setPending(true);setMessage("");
  try{
   const source=await getStockConversion(id);
   operationId.current??=crypto.randomUUID();
   const result=await createStockConversion({companyId:source.companyId,channelId:source.channelId,locationId:source.locationId,documentDate:date,note:source.note,inputs:source.inputs,outputs:source.outputs,operationId:operationId.current});
   if(result.error)setMessage(result.error);
   else if(result.success){setMessage("Conversion saved for syncing.");operationId.current=null;onDone();}
  }catch{setMessage("Could not store the conversion. Retry when connected.");}
  finally{busy.current=false;setPending(false);}
 }
 return <div onClick={event=>event.stopPropagation()} onMouseDown={event=>event.stopPropagation()} className="flex min-w-72 flex-wrap items-center gap-2">
  <button type="button" onClick={onEdit} className="rounded border border-sand px-2 py-1.5 text-xs text-navy-800">Edit</button>
  <div className="w-36"><DateField aria-label={`Conversion date for ${number}`} value={date} onChange={setDate} required className="w-full rounded border border-sand px-2 py-1.5 text-xs"/></div>
  <button type="button" disabled={pending} onClick={()=>void convert()} className="rounded bg-navy-800 px-2 py-1.5 text-xs text-white disabled:opacity-50">{pending?"Storing…":"Convert"}</button>
  {message&&<p role="status" className="w-full whitespace-normal text-xs text-steel">{message}</p>}
 </div>;
}
export function StockConversionManager({rows,options}:{rows:Awaited<ReturnType<typeof listStockConversions>>;options:Options}){
 const [modal,setModal]=useState<string|null>(null),[detail,setDetail]=useState<Detail|null>(null),[error,setError]=useState("");
 const request=useRef(0),router=useRouter();
 function create(){request.current++;setError("");setDetail(null);setModal("new");}
 function close(){request.current++;setModal(null);setDetail(null);}
 useNewEntry(create);
 async function edit(id:string){
  const version=++request.current;setModal(id);setDetail(null);setError("");
  try{const result=await getStockConversion(id);if(version===request.current)setDetail(result);}
  catch(problem){if(version===request.current)setError(problem instanceof Error?problem.message:"Could not load this conversion.");}
 }
 function done(){close();router.refresh();}
 const tableColumns:ColumnDef[]=[...columns,{key:"actions",label:"",width:340,render:row=><ConvertAgain key={String(row.id)} id={String(row.id)} number={String(row.number)} onEdit={()=>void edit(String(row.id))} onDone={()=>router.refresh()}/>}];
 return <div className="flex h-full flex-col gap-3">
  <PageHeader title="Stock Conversions" subtitle="Purchased products consumed into other products; quantities and recorded value are tracked together."><button type="button" onClick={create} className="rounded bg-navy-800 px-3 py-2 text-sm text-white">New conversion</button></PageHeader>
  <DataTable columns={tableColumns} rows={rows.map(row=>({...row,date:formatDate(row.date),cost:money(row.cost)}))} idKey="id" onRowClick={row=>void edit(String(row.id))} searchPlaceholder="Search conversions…" emptyMessage="No stock conversions posted yet."/>
  {modal&&<Dialog title={modal==="new"?"Convert Stock into Products":`Edit Conversion${detail?` — ${detail.number}`:""}`} onClose={close} size="xwide">
   {error?<p role="alert" className="text-sm text-error">{error}</p>:modal==="new"||detail?<FormRecovery key={modal} domain="documents" id={detail?.id??"stock-conversion"} revision={detail?._revision??"0"} createAction={modal==="new"?"stock-conversions.createStockConversion":undefined}><ConversionEntry options={options} defaults={detail??undefined} onDone={done}/></FormRecovery>:<p className="text-sm text-steel">Loading conversion…</p>}
  </Dialog>}
 </div>;
}
