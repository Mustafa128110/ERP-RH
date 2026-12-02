import type {ProductEditInput,ProductEditData} from "./actions/products";
import type {TableCellChange} from "./table-grid";
import type {Row} from "./table";
export type RateKey="rate1"|"rate2"|"rate3"|"salesRate";
export type StockSheetRow=ProductEditInput&{_revision:string;rate1:string;rate2:string;rate3:string;salesRate:string;rateChanges?:RateKey[]};
// Preserve unchanged view-row identities, so the table can reuse its search
// index instead of serializing every product again on each cell edit.
export function stockSheetRowView(data:ProductEditData|null,source:Row[],locationId:string){
 const stocks=new Map(data?.rows.map(row=>[row.id,row])??[]),shown=new Map(source.map(row=>[row.id,row])),ruleNames=new Map(data?.ruleOptions.map(rule=>[rule.id,rule.name])??[]);
 const cache=new WeakMap<StockSheetRow,Row>();
 return (row:StockSheetRow):Row=>{
  const found=cache.get(row);if(found)return found;
  const {rateChanges,ruleIds,...values}=row;
  const value:Row={...values,_rateChanges:rateChanges?.join(",")??"",ruleIds:ruleIds?.map(id=>ruleNames.get(id)??"").filter(Boolean).join(", ")??"",_ruleIds:ruleIds?.join(",")??"",onHand:locationId?stocks.get(row.id)?.stock.filter(stock=>(stock.locationId??"unassigned")===locationId).reduce((sum,stock)=>sum+stock.onHand,0)??0:shown.get(row.id)?.onHand??"—"};
  cache.set(row,value);return value;
 };
}
export const STOCK_SHEET_EDITABLE_KEYS=["sku","name","urduName","categoryName","brandName","unitName","ruleIds","targetQty","salesRate","rate1","rate2","rate3","taxable","isActive"] as const;
type Option={id:string;name:string};
export function stockSheetPatches(changes:TableCellChange[],options:{categories:Option[];brands:Option[];units:Option[];rules:Option[]}):Map<string,Partial<StockSheetRow>>{
 const patches=new Map<string,Partial<StockSheetRow>>();
 const lookups={categoryName:{key:"categoryId",options:options.categories},brandName:{key:"brandId",options:options.brands},unitName:{key:"unitId",options:options.units}};
 for(const {id,key,value} of changes){
  if(!(STOCK_SHEET_EDITABLE_KEYS as readonly string[]).includes(key))continue;
  let patch:Partial<StockSheetRow>;
  if(key==="taxable"||key==="isActive")patch={[key]:/^(true|1|yes)$/i.test(value)};
  else if(key==="ruleIds")patch={ruleIds:value.split(",").map(name=>options.rules.find(rule=>rule.name===name.trim())?.id).filter((id):id is string=>!!id)};
  else if(key in lookups){const lookup=lookups[key as keyof typeof lookups];patch={[key]:value,[lookup.key]:lookup.options.find(option=>option.name===value)?.id??""};}
  else patch={[key]:value};
  patches.set(id,{...patches.get(id),...patch});
 }
 return patches;
}
export function stockSheetError(rows:StockSheetRow[]):string|null{
 if(!Array.isArray(rows)||!rows.length||rows.length>2000)return "Save between 1 and 2,000 changed products at a time.";
 const ids=new Set<string>();
 for(const [index,row]of rows.entries()){
  const label=`Row ${index+1}`;
  if(!row||!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(row.id)||ids.has(row.id))return `${label}: choose a different existing product in each row.`;
  ids.add(row.id);
  if(row.rateChanges!==undefined&&(!Array.isArray(row.rateChanges)||row.rateChanges.some(key=>!["rate1","rate2","rate3","salesRate"].includes(key))))return `${label}: the edited price columns are invalid.`;
  if(typeof row._revision!=="string"||!/^\d+$/.test(row._revision))return `${label}: reload the product before editing it.`;
  if(typeof row.name!=="string"||!row.name.trim()||row.name.length>255||typeof row.sku!=="string"||!row.sku.trim()||row.sku.length>100)return `${label}: enter a name (up to 255 characters) and SKU (up to 100).`;
  for(const key of ["rate1","rate2","rate3","salesRate"] as const){const value=row[key];if(typeof value!=="string"||value!==""&&(!Number.isFinite(Number(value))||Number(value)<0||Number(value)>99999999999))return `${label}: ${key} must be a finite price, zero or more.`;}
  if(typeof row.targetQty!=="string"||row.targetQty!==""&&(!Number.isFinite(Number(row.targetQty))||Number(row.targetQty)<0))return `${label}: counted stock must be zero or more.`;
 }
 return null;
}
