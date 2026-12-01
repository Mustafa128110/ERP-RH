import "server-only";
import {eq} from "drizzle-orm";
import {db} from "@/lib/db";
import {documentSettlements} from "@/lib/db/schema";
import {adjustSettlementBalancesBatch,type SettlementMovement} from "@/lib/actions/settlement";
import type {SalePaymentPart} from "@/lib/sale-payments";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
export function salePaymentMovements(parts:readonly SalePaymentPart[],companyId:string,sign:1|-1):SettlementMovement[]{return parts.map(row=>({direction:"in",amount:row.amount,bankAccountId:row.type==="account"?row.accountId:null,cashAccountId:row.type==="cash"?row.accountId:null,chequeId:null,sign,companyId}));}
export async function storeSalePayments(tx:Tx,documentId:string,companyId:string,parts:SalePaymentPart[],cheque?:{id:string;amount:string}){
 await tx.delete(documentSettlements).where(eq(documentSettlements.documentId,documentId));
 if(!parts.length){
  if(cheque)await adjustSettlementBalancesBatch(tx,[{direction:"in",amount:cheque.amount,bankAccountId:null,cashAccountId:null,chequeId:cheque.id,sign:1,companyId}]);
  return;
 }
 await tx.insert(documentSettlements).values(parts.map((row,index)=>({documentId,companyId,position:index,bankAccountId:row.type==="account"?row.accountId:null,cashAccountId:row.type==="cash"?row.accountId:null,amount:row.amount})));
 await adjustSettlementBalancesBatch(tx,salePaymentMovements(parts,companyId,1));
}
export async function reverseSalePayments(tx:Tx,documentId:string,companyId:string,fallback:Omit<SettlementMovement,"direction"|"sign"|"companyId">){
 const parts=await tx.select().from(documentSettlements).where(eq(documentSettlements.documentId,documentId)).orderBy(documentSettlements.position).for("update");
 const movements:SettlementMovement[]=parts.length?parts.map(row=>({direction:"in",amount:row.amount,bankAccountId:row.bankAccountId,cashAccountId:row.cashAccountId,chequeId:null,sign:-1,companyId})):Number(fallback.amount)>0?[{...fallback,direction:"in",sign:-1,companyId}]:[];
 await adjustSettlementBalancesBatch(tx,movements);
}
