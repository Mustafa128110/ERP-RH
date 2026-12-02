import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {eq,inArray,sql} from "drizzle-orm";
import {db} from "@/lib/db";
import {units,items,unitConversions,itemUnitConversionRules,documents,documentLines,inventoryTransactions} from "@/lib/db/schema";
import {effectiveRuleItemIds,removeUnitConversionRule} from "./unit-conversion";

async function main(){
 const rollback=new Error("rollback rule deletion fixtures");
 try{await db.transaction(async tx=>{
  const [company]=await tx.execute<{id:string}>(sql`SELECT id FROM companies LIMIT 1`);
  const [type]=await tx.execute<{id:number}>(sql`SELECT id FROM document_types WHERE company_id=${company.id}::uuid AND code='STOCK_OPENING' LIMIT 1`);
  assert.ok(type,"A stock opening document type is required for this check.");
  const token=randomUUID(),piece=randomUUID(),dozen=randomUUID(),pack=randomUUID(),alternate=randomUUID();
  const removed=randomUUID(),upstream=randomUUID(),retained=randomUUID(),ids=[randomUUID(),randomUUID(),randomUUID()];
  await tx.insert(units).values([{id:piece,name:`QA piece ${token}`},{id:dozen,name:`QA dozen ${token}`},{id:pack,name:`QA pack ${token}`},{id:alternate,name:`QA alternate ${token}`}]);
  await tx.insert(items).values(ids.map((id,index)=>({id,companyId:company.id,name:`QA rule product ${index} ${token}`,sku:`QA-${index}-${token}`,baseUnitId:piece})));
  await tx.insert(unitConversions).values([{id:removed,name:`QA deleted ${token}`,fromUnitId:dozen,toUnitId:piece,multiplier:"12"},{id:upstream,name:`QA upstream ${token}`,fromUnitId:pack,toUnitId:dozen,multiplier:"2"},{id:retained,name:`QA retained ${token}`,fromUnitId:alternate,toUnitId:piece,multiplier:"24"}]);
  await tx.insert(itemUnitConversionRules).values([{itemId:ids[0],ruleId:removed},{itemId:ids[1],ruleId:removed},{itemId:ids[1],ruleId:retained},{itemId:ids[2],ruleId:upstream}]);
  const document=randomUUID(),lineIds=ids.map(()=>randomUUID());
  await tx.insert(documents).values({id:document,companyId:company.id,documentTypeId:type.id,number:`QA-RULE-${token}`,documentDate:"2026-12-02",status:"posted"});
  await tx.insert(documentLines).values(ids.map((id,index)=>({id:lineIds[index],companyId:company.id,documentId:document,lineNo:index+1,itemId:id,unitId:index===2?pack:dozen,quantity:index===0?"2":index===1?"3":"1",baseQuantity:index===1?"36":"24"})));
  await tx.insert(inventoryTransactions).values(lineIds.map((id,index)=>({companyId:company.id,documentLineId:id,movement:1,quantity:index===0?"2":index===1?"3":"1",baseQuantity:index===1?"36":"24",totalCost:"120",unitCost:"5"})));
  assert.deepEqual(new Set(await effectiveRuleItemIds(tx,removed)),new Set(ids),"downstream users are included before detaching the rule");
  const affected=await removeUnitConversionRule(tx,removed);
  assert.deepEqual(new Set(affected),new Set(ids));
  assert.equal((await tx.select().from(unitConversions).where(eq(unitConversions.id,removed))).length,0);
  assert.equal((await tx.select().from(itemUnitConversionRules).where(eq(itemUnitConversionRules.ruleId,removed))).length,0,"the deleted rule is removed from every assigned product");
  const remaining=await tx.select().from(itemUnitConversionRules).where(inArray(itemUnitConversionRules.itemId,ids));
  assert.deepEqual(new Set(remaining.map(row=>row.ruleId)),new Set([retained,upstream]),"other rules are retained");
  const quantities=await tx.select({quantity:documentLines.baseQuantity}).from(documentLines).where(eq(documentLines.documentId,document)).orderBy(documentLines.lineNo);
  assert.deepEqual(quantities.map(row=>Number(row.quantity)),[2,3,1],"derived quantities no longer use the deleted direct or inherited rule");
  assert.deepEqual(await effectiveRuleItemIds(tx,removed),[]);
  throw rollback;
 });}catch(error){if(error!==rollback)throw error;}
 console.log("Unit rule deletion removes every product assignment, preserves unrelated rules and rebuilds direct/inherited stock (rolled back)");
}
main().finally(()=>db.$client.end()).catch(error=>{console.error(error);process.exitCode=1;});
