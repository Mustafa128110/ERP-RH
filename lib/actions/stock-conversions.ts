"use server";
import {and,eq,sql} from "drizzle-orm";
import {revalidatePath} from "next/cache";
import {db} from "@/lib/db";
import {getLiveSession,getSession} from "@/lib/auth/session";
import {requirePermission,requireAnyPermission} from "@/lib/auth/permissions";
import {companyInPermissionScope} from "@/lib/auth/scope";
import {documents,documentTypes,documentLines,inventoryTransactions} from "@/lib/db/schema";
import {resolveChannel,channelInScope} from "@/lib/queries/channels";
import {postStockConversion} from "@/lib/queries/stock-conversion";
import {type StockConversionValues,validateConversion,conversionLines,restoredConversionShares} from "@/lib/stock-conversion";
import {OperationError} from "@/lib/operation-errors";
import {guard,DUPLICATE,type ActionResult} from "@/lib/actions/guard";
import {recordAudit} from "@/lib/actions/audit";
import {ensureDocumentType} from "@/lib/actions/document-numbering";
import {CACHE,invalidateLookups,invalidateReads,READ_DOMAIN,getStockFormOptions} from "@/lib/queries/lookups";

export async function listStockConversions(){
 const session=await getSession();requireAnyPermission(session,["stock","stock_adjustments"],"view");
 const scope=await companyInPermissionScope(documents.companyId,session,session.globalPermissions.has("stock.view")||[...session.permissionsByCompany.values()].some(set=>set.has("stock.view"))?"stock":"stock_adjustments");
 const channel=await channelInScope(documents.saleType);
 return [...await db.execute<{id:string;number:string;date:string;channel:string;location:string;inputs:string;outputs:string;cost:string;note:string|null}>(sql`
 SELECT documents.id,documents.number,documents.document_date::text AS date,sc.name AS channel,coalesce(locations.name,'Unassigned') AS location,
  string_agg(items.name||' × '||dl.quantity::text,', ' ORDER BY dl.line_no) FILTER(WHERE it.movement=-1) AS inputs,
  string_agg(items.name||' × '||dl.quantity::text,', ' ORDER BY dl.line_no) FILTER(WHERE it.movement=1) AS outputs,
  coalesce(sum(it.total_cost) FILTER(WHERE it.movement=1),0)::text AS cost,documents.reason AS note
 FROM documents JOIN document_types dt ON dt.id=documents.document_type_id JOIN sales_channels sc ON sc.id=documents.sale_type
 JOIN document_lines dl ON dl.document_id=documents.id JOIN items ON items.id=dl.item_id JOIN inventory_transactions it ON it.document_line_id=dl.id
 LEFT JOIN locations ON locations.id=dl.location_id
 WHERE dt.code::text='STOCK_CONVERSION' AND documents.status='posted' AND ${scope??sql`false`} AND ${channel??sql`true`}
 GROUP BY documents.id,sc.name,locations.name ORDER BY documents.document_date DESC,documents.created_at DESC`)];
}
export async function getConversionOptions(){return getStockFormOptions();}
export async function getStockConversion(id:string){
 const session=await getSession();requireAnyPermission(session,["stock","stock_adjustments"],"view");
 const permissionModule=session.globalPermissions.has("stock.view")||[...session.permissionsByCompany.values()].some(set=>set.has("stock.view"))?"stock":"stock_adjustments";
 const scope=await companyInPermissionScope(documents.companyId,session,permissionModule);
 const channel=await channelInScope(documents.saleType);
 const [header]=await db.select({id:documents.id,number:documents.number,companyId:documents.companyId,channelId:documents.saleType,documentDate:documents.documentDate,note:documents.reason,_revision:sql<string>`${documents}.xmin::text`}).from(documents).innerJoin(documentTypes,eq(documentTypes.id,documents.documentTypeId)).where(and(eq(documents.id,id),eq(documentTypes.code,"STOCK_CONVERSION"),eq(documents.status,"posted"),scope,channel));
 if(!header)throw new OperationError("Conversion not found in your current scope.");
 const lines=await db.select({itemId:documentLines.itemId,unitId:documentLines.unitId,locationId:documentLines.locationId,quantity:documentLines.quantity,salesRate:documentLines.unitPrice,costShare:documentLines.conversionCostShare,movement:inventoryTransactions.movement,cost:inventoryTransactions.totalCost}).from(documentLines).innerJoin(inventoryTransactions,eq(inventoryTransactions.documentLineId,documentLines.id)).where(eq(documentLines.documentId,id)).orderBy(documentLines.lineNo);
 if(session!.warehouseIds.length&&lines.some(row=>!row.locationId||!session!.warehouseIds.includes(row.locationId)))throw new OperationError("This conversion uses a warehouse outside your access.");
 const outgoing=lines.filter(row=>row.movement===1),shares=restoredConversionShares(outgoing);
 const value:StockConversionValues={...header,channelId:header.channelId??"counter",note:header.note??"",locationId:lines[0]?.locationId??null,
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
  if(session.warehouseIds.length&&!input.locationId)return {error:"Choose a warehouse assigned to your role."};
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
