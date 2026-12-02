"use client";
import {useRef,useState} from "react";
import {createStockConversionFormulas,updateStockConversionFormula,type getConversionOptions,type getStockConversionFormula} from "@/lib/client-actions/stock-conversions";
import {useChannels,ChannelField} from "@/components/layout/ChannelProvider";
import {entryChannel} from "@/lib/sale-constants";
import {useRecoveryState} from "@/components/ui/FormRecovery";
import {ComboBox} from "@/components/ui/ComboBox";
import {gridKeyDown,gridSelectionProps} from "@/components/ui/grid-keys";
import {gridCellInputClass as cellInput,gridHeadingClass as thClass,gridCellClass as tdClass} from "@/components/ui/form-styles";
import {useTableColumnLayout} from "@/components/ui/useTableColumnLayout";
import type {ColumnDef} from "@/lib/table";
import {blankConversionLine,validateConversion,type ConversionFormula} from "@/lib/stock-conversion";
import {findProductName} from "@/lib/product-name";

type Options=Awaited<ReturnType<typeof getConversionOptions>>;
type Detail=Awaited<ReturnType<typeof getStockConversionFormula>>;
type InputRow={itemId:string;itemName:string;unitId:string;unitName:string;quantity:string};
type OutputRow=InputRow&{salesRate:string;costShare:string};
type FormulaRows={key:string;inputs:InputRow[];outputs:OutputRow[]};
const blankInput=():InputRow=>({itemId:"",itemName:"",unitId:"",unitName:"",quantity:""});
const blankOutput=():OutputRow=>({...blankInput(),salesRate:"",costShare:""});
const blankFormula=():FormulaRows=>({key:crypto.randomUUID(),inputs:[blankInput()],outputs:[blankOutput()]});
const active=(row:InputRow)=>!blankConversionLine(row);
const complete=(row:InputRow)=>!!row.itemName.trim()&&!!row.unitId&&Number(row.quantity)>0;
function trailing<T extends InputRow>(rows:T[],blank:()=>T):T[]{return !rows.length||complete(rows[rows.length-1])?[...rows,blank()]:rows;}
function shares(rows:OutputRow[]):OutputRow[]{const count=rows.filter(active).length;let index=0;return rows.map(row=>!active(row)?row:{...row,costShare:String(++index===count?100-Math.floor(10000/count)/100*(count-1):Math.floor(10000/count)/100)});}
const inputColumns:ColumnDef[]=[{key:"item",label:"Product",width:180},{key:"unit",label:"Unit",width:96},{key:"quantity",label:"Quantity",align:"right",width:88},{key:"remove",label:"",width:40}];
const outputColumns:ColumnDef[]=[{key:"item",label:"Product",width:180},{key:"unit",label:"Unit",width:96},{key:"quantity",label:"Quantity",align:"right",width:88},{key:"salesRate",label:"Selling rate",align:"right",width:96},{key:"costShare",label:"Cost share %",align:"right",width:96},{key:"remove",label:"",width:40}];

function FormulaGrid({value,onChange,options,index}:{value:FormulaRows;onChange:(next:FormulaRows)=>void;options:Options;index:number}){
 const inputContainer=useRef<HTMLDivElement>(null),outputContainer=useRef<HTMLDivElement>(null);
 const inputBody=useRef<HTMLTableSectionElement>(null),outputBody=useRef<HTMLTableSectionElement>(null);
 const inputLayout=useTableColumnLayout(inputColumns,[],inputContainer),outputLayout=useTableColumnLayout(outputColumns,[],outputContainer);
 function patchInput(position:number,patch:Partial<InputRow>){onChange({...value,inputs:trailing(value.inputs.map((row,i)=>i===position?{...row,...patch}:row),blankInput)});}
 function patchOutput(position:number,patch:Partial<OutputRow>){
  const next=value.outputs.map((row,i)=>i===position?{...row,...patch}:row);
  onChange({...value,outputs:trailing(value.outputs.filter(active).length===next.filter(active).length||patch.costShare!==undefined?next:shares(next),blankOutput)});
 }
 const product=(row:InputRow,change:(patch:Partial<OutputRow>)=>void,label:string)=><ComboBox value={row.itemName} options={options.itemOptions} placeholder="Choose or type product" inputProps={{"aria-label":label}} className={cellInput} onChange={name=>{
  const item=findProductName(options.itemOptions,name),base=options.unitOptions.find(unit=>unit.id===item?.baseUnitId);
  change({itemName:name,itemId:item?.id??"",...(item?{unitId:base?.id??"",unitName:base?.name??"",salesRate:item.salesRate??"0"}:{})});
 }}/>;
 const unit=(row:InputRow,change:(patch:Partial<InputRow>)=>void,label:string)=><ComboBox value={row.unitName} options={options.unitOptions} placeholder="Unit" inputProps={{"aria-label":label}} className={cellInput} onChange={name=>change({unitName:name,unitId:findProductName(options.unitOptions,name)?.id??""})}/>;
 return <div className="overflow-x-auto pb-1"><div className="grid min-w-[960px] grid-cols-[minmax(0,1fr)_32px_minmax(0,1.4fr)] items-start gap-2">
  <section className="min-w-0 space-y-2"><h3 className="text-sm font-semibold text-navy-800">Consumed products</h3>
   <div ref={inputContainer} className="overflow-x-auto rounded border border-sand">
    <table aria-label={`Consumed products for formula ${index+1}`} data-column-layout="managed" className="conversion-items-grid md:table-fixed border-collapse text-sm" style={{width:inputLayout.measured?inputLayout.tableWidth:"100%",minWidth:inputLayout.minimumWidth}}>
     <colgroup>{inputColumns.map(column=><col key={column.key} style={{width:inputLayout.getWidth(column)}}/>)}</colgroup>
     <thead><tr>{inputColumns.map(column=><th key={column.key} className={thClass} style={{height:"3rem"}}>{column.label}</th>)}</tr></thead>
     <tbody ref={inputBody} {...gridSelectionProps} onKeyDown={event=>gridKeyDown(event,inputBody,()=>event.currentTarget.closest("form")?.requestSubmit())}>
      {value.inputs.map((row,position)=><tr key={position}>
       <td data-label="Product" className={`${tdClass} conversion-line-item`}>{product(row,patch=>patchInput(position,patch),`Formula ${index+1} consumed product ${position+1}`)}</td>
       <td data-label="Unit" className={`${tdClass} conversion-line-fact`}>{unit(row,patch=>patchInput(position,patch),`Formula ${index+1} consumed unit ${position+1}`)}</td>
       <td data-label="Quantity" className={`${tdClass} conversion-line-fact`}><input aria-label={`Formula ${index+1} consumed quantity ${position+1}`} placeholder="Qty" required={active(row)} type="number" min="0.001" step="0.001" className={`${cellInput} text-right`} value={row.quantity} onChange={event=>patchInput(position,{quantity:event.target.value})}/></td>
       <td data-label="Remove" className="conversion-line-action border border-sand text-center"><button type="button" className="h-9 w-full text-steel hover:text-error disabled:opacity-40" disabled={!active(row)} aria-label={`Remove consumed product ${position+1} from formula ${index+1}`} onClick={()=>onChange({...value,inputs:trailing(value.inputs.filter((_,i)=>i!==position),blankInput)})}>✕</button></td>
      </tr>)}
     </tbody>
    </table>
   </div>
  </section>
  <span aria-label="equals" className="pt-10 text-center text-2xl font-semibold text-navy-800">=</span>
  <section className="min-w-0 space-y-2"><h3 className="text-sm font-semibold text-navy-800">Produced products</h3>
   <div ref={outputContainer} className="overflow-x-auto rounded border border-sand">
    <table aria-label={`Produced products for formula ${index+1}`} data-column-layout="managed" className="conversion-items-grid md:table-fixed border-collapse text-sm" style={{width:outputLayout.measured?outputLayout.tableWidth:"100%",minWidth:outputLayout.minimumWidth}}>
     <colgroup>{outputColumns.map(column=><col key={column.key} style={{width:outputLayout.getWidth(column)}}/>)}</colgroup>
     <thead><tr>{outputColumns.map(column=><th key={column.key} className={thClass} style={{height:"3rem"}}>{column.label}</th>)}</tr></thead>
     <tbody ref={outputBody} {...gridSelectionProps} onKeyDown={event=>gridKeyDown(event,outputBody,()=>event.currentTarget.closest("form")?.requestSubmit())}>
      {value.outputs.map((row,position)=><tr key={position}>
       <td data-label="Product" className={`${tdClass} conversion-line-item`}>{product(row,patch=>patchOutput(position,patch),`Formula ${index+1} produced product ${position+1}`)}</td>
       <td data-label="Unit" className={`${tdClass} conversion-line-fact`}>{unit(row,patch=>patchOutput(position,patch),`Formula ${index+1} produced unit ${position+1}`)}</td>
       {(["quantity","salesRate","costShare"] as const).map(key=><td key={key} data-label={key==="quantity"?"Quantity":key==="salesRate"?"Selling rate":"Cost share %"} className={`${tdClass} conversion-line-fact`}><input aria-label={`Formula ${index+1} produced ${key} ${position+1}`} required={key!=="salesRate"&&active(row)} placeholder={key==="quantity"?"Qty":key==="salesRate"?"0.00":"100"} type="number" min={key==="salesRate"?"0":"0.001"} max={key==="costShare"?"100":undefined} step="any" value={row[key]} onChange={event=>patchOutput(position,{[key]:event.target.value})} className={`${cellInput} text-right`}/></td>)}
       <td data-label="Remove" className="conversion-line-action border border-sand text-center"><button type="button" className="h-9 w-full text-steel hover:text-error disabled:opacity-40" disabled={!active(row)} aria-label={`Remove produced product ${position+1} from formula ${index+1}`} onClick={()=>onChange({...value,outputs:trailing(shares(value.outputs.filter((_,i)=>i!==position)),blankOutput)})}>✕</button></td>
      </tr>)}
     </tbody>
    </table>
   </div>
   <p className="text-xs text-steel">Cost shares must total 100%.</p>
  </section>
 </div></div>;
}

export function ConversionEntry({options,onDone,defaults}:{options:Options;onDone:()=>void;defaults?:Detail}){
 const {channels,selected}=useChannels();
 const [channelId,setChannelId]=useRecoveryState("channelId",defaults?.channelId??entryChannel(channels,selected));
 const initialRow=(row:{itemId:string;unitId:string;quantity:number}):InputRow=>({...row,itemName:options.itemOptions.find(item=>item.id===row.itemId)?.name??"",unitName:options.unitOptions.find(unit=>unit.id===row.unitId)?.name??"",quantity:String(row.quantity)});
 const [formulas,setFormulas]=useRecoveryState<FormulaRows[]>("formulas",()=>defaults?[{key:defaults.id,inputs:[...defaults.inputs.map(initialRow),blankInput()],outputs:[...defaults.outputs.map(row=>({...initialRow(row),salesRate:String(row.salesRate),costShare:String(row.costShare)})),blankOutput()]}]:[blankFormula()]);
 const [operationId]=useRecoveryState("operationId",()=>crypto.randomUUID());
 const [pending,setPending]=useState(false),[error,setError]=useState("");const busy=useRef(false);
 async function submit(event:React.FormEvent){event.preventDefault();if(busy.current)return;setError("");
  let prepared:ConversionFormula[];
  try{prepared=formulas.map((formula,index)=>{
   const inputs=formula.inputs.filter(active).map(row=>{
    const item=options.itemOptions.find(item=>item.id===row.itemId)??findProductName(options.itemOptions,row.itemName),unit=findProductName(options.unitOptions,row.unitName);
    if(!item||!unit)throw new Error(`Formula ${index+1}: choose an existing consumed product and stock unit on every row.`);
    return {itemId:item.id,unitId:unit.id,quantity:Number(row.quantity)};
   });
   const outputs=formula.outputs.filter(active).map(row=>{
    const item=options.itemOptions.find(item=>item.id===row.itemId)??findProductName(options.itemOptions,row.itemName),unit=findProductName(options.unitOptions,row.unitName);
    return {itemId:item?.id??"",newName:item?undefined:row.itemName.trim(),unitId:unit?.id??"",quantity:Number(row.quantity),salesRate:Number(row.salesRate),costShare:Number(row.costShare)};
   });
   try{validateConversion(inputs,outputs);}catch(problem){throw new Error(`Formula ${index+1}: ${problem instanceof Error?problem.message:"Check the product rows."}`);}
   return {inputs,outputs};
  });}catch(problem){setError(problem instanceof Error?problem.message:"Check the formula rows.");return;}
  const payload={companyId:defaults?.companyId??options.companyOptions[0]?.id??"",channelId,formulas:prepared,operationId};
  busy.current=true;setPending(true);
  try{const result=defaults?await updateStockConversionFormula(defaults.id,{...payload,_revision:defaults._revision}):await createStockConversionFormulas(payload);if(result.error)setError(result.error);else if(result.success)onDone();}
  catch{setError("Could not store the formulas. Your rows are preserved; retry the same operation.");}finally{busy.current=false;setPending(false);}
 }
 return <form onSubmit={event=>void submit(event)} className="flex flex-col gap-4">
  <fieldset disabled={pending} className="contents">
   <ChannelField value={channelId} onChange={setChannelId} className="w-full sm:w-52"/>
   {formulas.map((formula,index)=><fieldset key={formula.key} className="min-w-0 rounded border border-sand p-3">
    <legend className="px-1 text-sm font-semibold">Formula {index+1}</legend>
    {formulas.length>1&&<button type="button" className="mb-2 text-xs text-error" onClick={()=>setFormulas(current=>current.filter(row=>row.key!==formula.key))}>Remove formula {index+1}</button>}
    <FormulaGrid value={formula} options={options} index={index} onChange={next=>setFormulas(current=>current.map(row=>row.key===formula.key?next:row))}/>
   </fieldset>)}
   {!defaults&&<button type="button" className="self-start rounded border border-sand px-3 py-2 text-sm text-navy-800" onClick={()=>setFormulas(current=>[...current,blankFormula()])}>Add another conversion</button>}
  </fieldset>
  {error&&<p role="alert" className="text-sm text-error">{error}</p>}
  <button type="submit" disabled={pending} className="self-end rounded bg-navy-800 px-4 py-2 text-sm text-white disabled:opacity-50">{pending?"Storing…":defaults?"Save formula":"Save formulas"}</button>
 </form>;
}
