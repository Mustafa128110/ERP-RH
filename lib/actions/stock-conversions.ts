"use server";
import {and,eq,sql} from "drizzle-orm";
import {revalidatePath} from "next/cache";
import {db} from "@/lib/db";
import {getLiveSession,getSession} from "@/lib/auth/session";
import {requirePermission,requireAnyPermission} from "@/lib/auth/permissions";
import {companyInPermissionScope} from "@/lib/auth/scope";
import {documents,documentTypes,documentLines,inventoryTransactions,locations} from "@/lib/db/schema";
import {resolveChannel,channelInScope} from "@/lib/queries/channels";
import {postStockConversion} from "@/lib/queries/stock-conversion";
import {type StockConversionValues,type ConversionFormulaValues,validateConversion,conversionLines,restoredConversionShares} from "@/lib/stock-conversion";
import {saveStockConversionFormulas} from "@/lib/queries/stock-conversion-formulas";
import {OperationError} from "@/lib/operation-errors";
import {guard,DUPLICATE,type ActionResult} from "@/lib/actions/guard";
import {recordAudit} from "@/lib/actions/audit";
import {ensureDocumentType} from "@/lib/actions/document-numbering";
import {CACHE,invalidateLookups,invalidateReads,READ_DOMAIN,getStockFormOptions} from "@/lib/queries/lookups";

export async function listStockConversions(){return listConversions(false);}
export async function listStockConversionFormulas(){return listConversions(true);}
async function listConversions(formula:boolean){
 const session=await getSession();requireAnyPermission(session,["stock","stock_adjustments"],"view");
 const scope=await companyInPermissionScope(documents.companyId,session,session.globalPermissions.has("stock.view")||[...session.permissionsByCompany.values()].some(set=>set.has("stock.view"))?"stock":"stock_adjustments");
 const channel=await channelInScope(documents.saleType);
 const warehouseScope=formula||!session.warehouseIds.length?sql`true`:sql`NOT EXISTS(SELECT 1 FROM document_lines restricted WHERE restricted.document_id=documents.id AND (restricted.location_id IS NULL OR restricted.location_id NOT IN (${sql.join(session.warehouseIds.map(id=>sql`${id}::uuid`),sql`, `)})))`;
 return [...await db.execute<{id:string;number:string;date:string;channel:string;location:string;destination:string;inputs:string;outputs:string;cost:string;note:string|null}>(sql`
 SELECT documents.id,documents.number,documents.document_date::text AS date,sc.name AS channel,
  max(coalesce(locations.name,'Unassigned')) FILTER(WHERE dl.stock_movement=-1) AS location,
  max(coalesce(locations.name,'Unassigned')) FILTER(WHERE dl.stock_movement=1) AS destination,
  string_agg(items.name||' × '||dl.quantity::text||' '||coalesce(units.symbol,units.name,''),', ' ORDER BY dl.line_no) FILTER(WHERE dl.stock_movement=-1) AS inputs,
  string_agg(items.name||' × '||dl.quantity::text||' '||coalesce(units.symbol,units.name,''),', ' ORDER BY dl.line_no) FILTER(WHERE dl.stock_movement=1) AS outputs,
  coalesce(sum(it.total_cost) FILTER(WHERE it.movement=1),0)::text AS cost,documents.reason AS note
 FROM documents JOIN document_types dt ON dt.id=documents.document_type_id JOIN sales_channels sc ON sc.id=documents.sale_type
 JOIN document_lines dl ON dl.document_id=documents.id JOIN items ON items.id=dl.item_id LEFT JOIN units ON units.id=dl.unit_id LEFT JOIN inventory_transactions it ON it.document_line_id=dl.id
 LEFT JOIN locations ON locations.id=dl.location_id
 WHERE dt.code::text='STOCK_CONVERSION' AND documents.status=${formula?"draft":"posted"} AND ${scope??sql`false`} AND ${channel??sql`true`} AND ${warehouseScope}
 GROUP BY documents.id,sc.name ORDER BY documents.document_date DESC,documents.created_at DESC`)];
}
export async function getConversionOptions(){return getStockFormOptions(false);}
export async function getStockConversion(id:string){return getConversion(id,false);}
export async function getStockConversionFormula(id:string){return getConversion(id,true);}
async function getConversion(id:string,formula:boolean){
 const session=await getSession();requireAnyPermission(session,["stock","stock_adjustments"],"view");
 const permissionModule=session.globalPermissions.has("stock.view")||[...session.permissionsByCompany.values()].some(set=>set.has("stock.view"))?"stock":"stock_adjustments";
 const scope=await companyInPermissionScope(documents.companyId,session,permissionModule);
 const channel=await channelInScope(documents.saleType);
 const [header]=await db.select({id:documents.id,number:documents.number,companyId:documents.companyId,channelId:documents.saleType,documentDate:documents.documentDate,formulaId:documents.sourceDocumentId,note:documents.reason,_revision:sql<string>`${documents}.xmin::text`}).from(documents).innerJoin(documentTypes,eq(documentTypes.id,documents.documentTypeId)).where(and(eq(documents.id,id),eq(documentTypes.code,"STOCK_CONVERSION"),eq(documents.status,formula?"draft":"posted"),scope,channel));
 if(!header)throw new OperationError("Conversion not found in your current scope.");
 const lines=await db.select({itemId:documentLines.itemId,unitId:documentLines.unitId,locationId:documentLines.locationId,quantity:documentLines.quantity,salesRate:documentLines.unitPrice,costShare:documentLines.conversionCostShare,movement:documentLines.stockMovement,cost:inventoryTransactions.totalCost}).from(documentLines).leftJoin(inventoryTransactions,eq(inventoryTransactions.documentLineId,documentLines.id)).where(eq(documentLines.documentId,id)).orderBy(documentLines.lineNo);
 if(!formula&&session!.warehouseIds.length&&lines.some(row=>!row.locationId||!session!.warehouseIds.includes(row.locationId)))throw new OperationError("This conversion uses a warehouse outside your access.");
 const outgoing=lines.filter(row=>row.movement===1),shares=restoredConversionShares(outgoing);
 const value:StockConversionValues={...header,formulaId:header.formulaId??undefined,channelId:header.channelId??"counter",note:header.note??"",locationId:lines.find(row=>row.movement===-1)?.locationId??null,destinationLocationId:outgoing[0]?.locationId??null,
  inputs:lines.filter(row=>row.movement===-1).map(row=>({itemId:row.itemId!,unitId:row.unitId!,quantity:Number(row.quantity)})),
  outputs:outgoing.map((row,index)=>({itemId:row.itemId!,unitId:row.unitId!,quantity:Number(row.quantity),salesRate:Number(row.salesRate),costShare:shares[index]}))};
 return {...value,id:header.id,number:header.number,_revision:header._revision};
}
export async function createStockConversion(input:StockConversionValues&{operationId:string}):Promise<ActionResult&{id?:string;number?:string}>{
 return guard("Couldn't post the stock conversion.",()=>saveConversion(input),{[DUPLICATE]:"A conversion number or product SKU is already in use. Please retry."});
}
export async function updateStockConversion(id:string,input:StockConversionValues&{operationId:string;_revision:string}):Promise<ActionResult&{id?:string;number?:string}>{
 return guard("Couldn't save the stock conversion.",()=>saveConversion(input,id),{[DUPLICATE]:"A product SKU is already in use. Please retry."});
}
async function saveConversion(input:StockConversionValues&{operationId:string;_revision?:string},editId?:string):Promise<ActionResult&{id?:string;number?:string}>{
  const session=await getLiveSession();requirePermission(session,"stock_adjustments",editId?"edit":"create",{companyId:input.companyId,warehouseId:input.locationId??undefined});
  if(editId){
   const previous=await getStockConversion(editId);
   requirePermission(session,"stock_adjustments","edit",{companyId:previous.companyId,warehouseId:previous.locationId??undefined});
   if(previous.companyId!==input.companyId)return {error:"A conversion cannot be moved to another company."};
   if(!input._revision)return {error:"Reopen this conversion before saving."};
  }
  const destination=input.destinationLocationId===undefined?input.locationId:input.destinationLocationId;
  requirePermission(session,"stock_adjustments",editId?"edit":"create",{companyId:input.companyId,warehouseId:destination??undefined});
  if(session.warehouseIds.length&&(!input.locationId||!destination))return {error:"Choose source and destination warehouses assigned to your role."};
  const chosenLocations=[...new Set([input.locationId,destination].filter((id):id is string=>!!id))];
  if(chosenLocations.length){const available=await db.select({id:locations.id}).from(locations).where(sql`${locations.id} IN (${sql.join(chosenLocations.map(id=>sql`${id}::uuid`),sql`, `)})`);if(available.length!==chosenLocations.length)return {error:"Choose valid source and destination warehouses."};}
  if(input.formulaId){const formula=await getStockConversionFormula(input.formulaId);if(formula.companyId!==input.companyId||formula.channelId!==input.channelId)return {error:"Choose a formula in this company and channel."};}
  if(!/^\d{4}-\d{2}-\d{2}$/.test(input.documentDate))return {error:"Choose a valid conversion date."};
  input={...input,...conversionLines(input.inputs,input.outputs)};
  try{validateConversion(input.inputs,input.outputs);}catch(error){if(error instanceof OperationError)return {error:error.message};throw error;}
  if(input.outputs.some(row=>!row.itemId))requirePermission(session,"products","create",{companyId:input.companyId});
  const channelId=await resolveChannel(input.channelId,editId);
  const type=await ensureDocumentType({companyId:input.companyId,code:"STOCK_CONVERSION",name:"Stock Conversion",series:"CV",affectsInventory:true,active:true});
  const result=await db.transaction(tx=>postStockConversion(tx,{...input,channelId,note:input.note?.trim()??"",userId:session.userId,documentTypeId:type.id,series:type.series},editId));
  await invalidateLookups(CACHE.items,CACHE.documentTypes);await invalidateReads(READ_DOMAIN.products,READ_DOMAIN.stock,READ_DOMAIN.sales,READ_DOMAIN.purchases);
  revalidatePath("/inventory/stock");revalidatePath("/sales");
  await recordAudit({action:editId?"update":"create",entity:"stock conversion",entityId:result.id,companyId:input.companyId,summary:result.number,detail:JSON.stringify({inputLines:input.inputs.length,outputLines:input.outputs.length,recordedCost:result.totalCost,productsCreated:result.productsCreated})});
  return {success:true,id:result.id,number:result.number};
}

export async function createStockConversionFormulas(input:ConversionFormulaValues):Promise<ActionResult>{
 return guard("Couldn't save the conversion formulas.",()=>saveFormulas(input),{[DUPLICATE]:"A formula number or product SKU is already in use. Please retry."});
}
export async function updateStockConversionFormula(id:string,input:ConversionFormulaValues):Promise<ActionResult>{
 return guard("Couldn't save the conversion formula.",()=>saveFormulas(input,id),{[DUPLICATE]:"A product SKU is already in use. Please retry."});
}
async function saveFormulas(input:ConversionFormulaValues,editId?:string):Promise<ActionResult>{
 const session=await getLiveSession();requirePermission(session,"stock_adjustments",editId?"edit":"create",{companyId:input.companyId});
 if(editId){const previous=await getStockConversionFormula(editId);if(previous.companyId!==input.companyId)return {error:"A formula cannot be moved to another company."};}
 if(input.formulas.some(formula=>formula.outputs.some(row=>!row.itemId)))requirePermission(session,"products","create",{companyId:input.companyId});
 const channelId=await resolveChannel(input.channelId,editId);
 const type=await ensureDocumentType({companyId:input.companyId,code:"STOCK_CONVERSION",name:"Stock Conversion",series:"CV",affectsInventory:true,active:true});
 const result=await db.transaction(tx=>saveStockConversionFormulas(tx,{...input,channelId,userId:session.userId,documentTypeId:type.id,series:type.series},editId));
 await invalidateLookups(CACHE.items,CACHE.documentTypes);await invalidateReads(READ_DOMAIN.products,READ_DOMAIN.stock,READ_DOMAIN.sales,READ_DOMAIN.purchases);
 revalidatePath("/inventory/stock");
 await recordAudit({action:editId?"update":"create",entity:"stock conversion formula",entityId:result.ids[0],companyId:input.companyId,summary:result.numbers.join(", "),detail:JSON.stringify(result)});
 return {success:true};
}
