import "server-only";
import {randomUUID} from "node:crypto";
import {and,eq,inArray,sql} from "drizzle-orm";
import {db} from "@/lib/db";
import {documents,documentLines,documentNumberLedger,items} from "@/lib/db/schema";
import {nextDocumentNumberRange} from "@/lib/db/document-numbers";
import {nextSequenceRange,SKU_SCOPE,formatSku} from "@/lib/db/sequences";
import {claimOperation,DuplicateOperationError} from "@/lib/actions/operation-id";
import {resolveBaseQuantities,MissingUnitConversionError} from "@/lib/queries/unit-conversion";
import {conversionLines,validateConversion,type ConversionFormulaValues} from "@/lib/stock-conversion";
import {OperationError} from "@/lib/operation-errors";
import {toTitleCase,todayISO} from "@/lib/format";

type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];

// Formulas are draft conversion documents. Only posting creates inventory
// transactions; editing a formula cannot rewrite a past conversion.
export async function saveStockConversionFormulas(tx:Tx,input:ConversionFormulaValues&{userId:string;documentTypeId:number;series:string},editId?:string){
 const formulas=input.formulas.map(formula=>conversionLines(formula.inputs,formula.outputs));
 if(!formulas.length||formulas.length>50||editId&&formulas.length!==1)throw new OperationError("Save between 1 and 50 formulas at a time.");
 formulas.forEach(formula=>validateConversion(formula.inputs,formula.outputs));
 if(formulas.reduce((sum,formula)=>sum+formula.inputs.length+formula.outputs.length,0)>1000)throw new OperationError("Save at most 1,000 formula lines at a time.");
 if(!await claimOperation(tx,input.operationId))throw new DuplicateOperationError();
 const [editing]=editId?await tx.select({id:documents.id,number:documents.number,_revision:sql<string>`${documents}.xmin::text`}).from(documents).where(and(eq(documents.id,editId),eq(documents.companyId,input.companyId),eq(documents.documentTypeId,input.documentTypeId),eq(documents.status,"draft"))).for("update"):[];
 if(editId&&(!editing||!input._revision||editing._revision!==input._revision))throw new OperationError("This formula changed. Reopen it before saving.");
 const requested=[...new Set(formulas.flatMap(formula=>[...formula.inputs,...formula.outputs].map(row=>row.itemId)).filter(Boolean))];
 const existing=await tx.select({id:items.id,baseUnitId:items.baseUnitId}).from(items).where(and(eq(items.companyId,input.companyId),eq(items.isActive,true),inArray(items.id,requested))).orderBy(items.id).for("update");
 if(existing.length!==requested.length||existing.some(row=>!row.baseUnitId))throw new OperationError("Choose active products with a base stock unit in your company.");
 const fresh=new Map<string,{id:string;name:string;unitId:string}>();
 for(const formula of formulas)for(const row of formula.outputs){
  if(row.itemId)continue;
  const name=toTitleCase(row.newName)!,key=name.toLowerCase();
  const product=fresh.get(key);
  if(product&&product.unitId!==row.unitId)throw new OperationError(`Use the same base unit for ${name} in every formula.`);
  if(!product)fresh.set(key,{id:randomUUID(),name,unitId:row.unitId});
  row.itemId=fresh.get(key)!.id;
 }
 const products=[...fresh.values()],skus=await nextSequenceRange(SKU_SCOPE,products.length,tx);
 if(products.length)await tx.insert(items).values(products.map((row,index)=>({id:row.id,companyId:input.companyId,name:row.name,baseUnitId:row.unitId,sku:formatSku(skus[index])})));
 const allLines=formulas.flatMap(formula=>[...formula.inputs,...formula.outputs]);
 let baseQuantities:number[];
 try{baseQuantities=await resolveBaseQuantities(tx,allLines);}catch(error){if(error instanceof MissingUnitConversionError)throw new OperationError(error.message);throw error;}
 if(baseQuantities.some(quantity=>quantity<0.001))throw new OperationError("Formula quantities must be at least 0.001 base units.");
 const numbers=editing?[editing.number]:await nextDocumentNumberRange(input.series,formulas.length,tx);
 const headers=formulas.map((_,index)=>({id:editing?.id??randomUUID(),companyId:input.companyId,saleType:input.channelId,documentTypeId:input.documentTypeId,number:numbers[index],status:"draft" as const,documentDate:todayISO(),reason:"Stock conversion formula",createdBy:input.userId}));
 if(editing){
  await tx.update(documents).set({saleType:input.channelId,updatedAt:new Date()}).where(eq(documents.id,editing.id));
  await tx.delete(documentLines).where(eq(documentLines.documentId,editing.id));
 }else{
  await tx.insert(documents).values(headers);
  await tx.insert(documentNumberLedger).values(headers.map(header=>({companyId:header.companyId,documentTypeId:header.documentTypeId,number:header.number,documentId:header.id})));
 }
 let position=0;
 await tx.insert(documentLines).values(formulas.flatMap((formula,index)=>[
  ...formula.inputs.map((row,line)=>({companyId:input.companyId,documentId:headers[index].id,lineNo:line+1,itemId:row.itemId,unitId:row.unitId,quantity:String(row.quantity),baseQuantity:String(baseQuantities[position++]),stockMovement:-1,unitPrice:"0",conversionCostShare:null})),
  ...formula.outputs.map((row,line)=>({companyId:input.companyId,documentId:headers[index].id,lineNo:formula.inputs.length+line+1,itemId:row.itemId,unitId:row.unitId,quantity:String(row.quantity),baseQuantity:String(baseQuantities[position++]),stockMovement:1,unitPrice:String(row.salesRate),conversionCostShare:String(row.costShare)})),
 ]));
 return {ids:headers.map(header=>header.id),numbers,productsCreated:products.length};
}
