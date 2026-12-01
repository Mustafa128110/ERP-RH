import {OperationError} from "./operation-errors";
export type PaidMode="yes"|"no"|"partial"|"mixed";
export const PAID_MODES:readonly PaidMode[]=["yes","no","partial","mixed"];
export const isPaidMode=(value:unknown):value is PaidMode=>typeof value==="string"&&PAID_MODES.includes(value as PaidMode);
export type SalePaymentPart={type:"cash"|"account";accountId:string;amount:string};
export function defaultChannelPaidMode(channels:readonly {id:string;defaultPaidMode?:string}[],id:string):PaidMode{
 const value=channels.find(row=>row.id===id)?.defaultPaidMode;
 return isPaidMode(value)?value:"yes";
}
export function parseMixedPayments(value:unknown):SalePaymentPart[]{
 let rows:unknown=value;
 if(typeof rows==="string"){try{rows=JSON.parse(rows);}catch{throw new OperationError("Check the mixed payment accounts and amounts.");}}
 if(!Array.isArray(rows)||!rows.length||rows.length>50)throw new OperationError("Add between 1 and 50 payment accounts.");
 return rows.map((row,index)=>{
  if(!row||typeof row!=="object"||(row.type!=="cash"&&row.type!=="account")||typeof row.accountId!=="string"||!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(row.accountId))throw new OperationError(`Payment ${index+1}: choose a cash or bank account.`);
  const amount=typeof row.amount==="string"||typeof row.amount==="number"?Number(row.amount):NaN;
  if(!Number.isFinite(amount)||amount<=0||Math.round(amount*100)<=0)throw new OperationError(`Payment ${index+1}: enter an amount greater than zero.`);
  return {type:row.type,accountId:row.accountId,amount:(Math.round(amount*100)/100).toFixed(2)};
 });
}
export const paymentPartsTotal=(parts:readonly SalePaymentPart[])=>parts.reduce((sum,row)=>sum+Math.round(Number(row.amount)*100),0)/100;
export function salesReceiptRows(parts:SalePaymentPart[],input:{companyId:string;contactId:string|null;contactName:string|null;saleType:string;paymentDate:string}){
 return parts.map(row=>({...input,direction:"received" as const,amount:row.amount,settlementType:row.type,bankAccountId:row.type==="account"?row.accountId:null,cashAccountId:row.type==="cash"?row.accountId:null,chequeId:null}));
}

export function readSalePayment(form:FormData,grandTotal:number){
 const mode=form.get("isPaid")??"no";
 if(!isPaidMode(mode))throw new OperationError("Choose Yes, No, Partial or Mixed for Paid?.");
 const nullable=(key:string)=>String(form.get(key)??"").trim()||null;
 const mixed=mode==="mixed"?parseMixedPayments(form.get("paymentsJson")):[];
 const entered=Number(form.get("paidAmount")??0);
 if((mode==="partial")&&(!Number.isFinite(entered)||entered<=0))throw new OperationError("Enter how much was paid, or set Paid? to No.");
 const paidAmount=mode==="yes"?grandTotal:mode==="mixed"?paymentPartsTotal(mixed):mode==="partial"?Math.round(entered*100)/100:0;
 const settles=mode!=="no";
 const settlementType=String(form.get("settlementType")??"cash") as "cash"|"account"|"cheque";
 const bankAccountId=settles&&mode!=="mixed"&&settlementType==="account"?nullable("bankAccountId"):null;
 const cashAccountId=settles&&mode!=="mixed"&&settlementType==="cash"?nullable("cashAccountId"):null;
 const chequeId=settles&&mode!=="mixed"&&settlementType==="cheque"?nullable("chequeId"):null;
 const parts:SalePaymentPart[]=mode==="mixed"?mixed:paidAmount>0&&(bankAccountId||cashAccountId)?[{type:bankAccountId?"account":"cash",accountId:(bankAccountId??cashAccountId)!,amount:paidAmount.toFixed(2)}]:[];
 return {mode,settles,paidAmount,isPaid:settles&&paidAmount>=grandTotal,settlementType,bankAccountId,cashAccountId,chequeId,parts};
}
