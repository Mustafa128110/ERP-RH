import {OperationError} from "./operation-errors";
export type ConversionInput = {itemId:string;unitId:string;quantity:number};
export type ConversionOutput = {itemId:string;newName?:string;unitId:string;quantity:number;salesRate:number;costShare:number};
export type ConversionFormula={inputs:ConversionInput[];outputs:ConversionOutput[]};
export type StockConversionValues=ConversionFormula&{companyId:string;channelId:string;locationId:string|null;destinationLocationId?:string|null;formulaId?:string;documentDate:string;note?:string};
export type ConversionFormulaValues={companyId:string;channelId:string;formulas:ConversionFormula[];operationId:string;_revision?:string};

// A consumed quantity scales the whole formula, including every other input.
export function scaleConversion(formula:ConversionFormula,inputIndex:number,quantity:number):ConversionFormula{
 const base=formula.inputs[inputIndex]?.quantity;
 if(!base||!Number.isFinite(quantity)||quantity<=0)throw new OperationError("Enter a consumed quantity greater than zero.");
 const factor=quantity/base;
 const scaled={inputs:formula.inputs.map(row=>({...row,quantity:Math.round(row.quantity*factor*1000)/1000})),outputs:formula.outputs.map(row=>({...row,quantity:Math.round(row.quantity*factor*1000)/1000}))};
 validateConversion(scaled.inputs,scaled.outputs);
 return scaled;
}
// Older documents have costs but no recipe percentages. Reconstruct a usable
// allocation from those costs; keep zero-cost outputs positive and distribute
// a completely unpriced conversion equally. New recipes retain exact shares.
export function restoredConversionShares(rows:{costShare:string|null;cost:string|null}[]):number[]{
 if(!rows.length)return [];
 if(rows.every(row=>row.costShare!==null))return rows.map(row=>Number(row.costShare));
 const total=rows.reduce((sum,row)=>sum+Number(row.cost),0);
 const weights=rows.map(row=>total>0?Math.max(Number(row.cost)/total,0.000001):1);
 const sum=weights.reduce((sum,weight)=>sum+weight,0);
 return weights.map(weight=>weight/sum*100);
}
const text=(value:unknown)=>typeof value==="string"?value.trim():"";
const nonzero=(value:unknown)=>value!==undefined&&value!==null&&String(value).trim()!==""&&Number(value)!==0;
const numeric=(value:unknown)=>typeof value==="number"?value:typeof value==="string"?Number(value):value==null?0:Number.NaN;
export function blankConversionLine(row:{itemId?:unknown;itemName?:unknown;newName?:unknown;unitId?:unknown;unitName?:unknown;quantity?:unknown;salesRate?:unknown}):boolean{
 return !text(row.itemId)&&!text(row.itemName)&&!text(row.newName)&&!text(row.unitId)&&!text(row.unitName)&&!nonzero(row.quantity)&&!nonzero(row.salesRate);
}
// Spare grid rows may carry a default cost share. It is allocation metadata,
// not a product. Retain partially filled rows so their mistakes are reported.
export function conversionLines(inputs:ConversionInput[],outputs:ConversionOutput[]){
 return {
  inputs:inputs.filter(row=>!blankConversionLine(row)).map(row=>({...row,quantity:numeric(row.quantity)})),
  outputs:outputs.filter(row=>!blankConversionLine(row)).map(row=>({...row,quantity:numeric(row.quantity),salesRate:numeric(row.salesRate),costShare:numeric(row.costShare)})),
 };
}
export function conversionCostShares(total:number,shares:number[]):number[]{
 if(!Number.isFinite(total)||total<0)throw new OperationError("The recorded input cost is invalid.");
 if(!shares.length||shares.some(share=>!Number.isFinite(share)||share<=0)||Math.abs(shares.reduce((sum,share)=>sum+share,0)-100)>0.001)throw new OperationError("Output cost shares must be positive and add up to 100%.");
 const cents=Math.round(total*100),exact=shares.map(share=>cents*share/100),allocated=exact.map(Math.floor);
 let remaining=cents-allocated.reduce((sum,value)=>sum+value,0);
 const priority=exact.map((value,index)=>({index,fraction:value-allocated[index]})).sort((a,b)=>b.fraction-a.fraction||a.index-b.index);
 for(const {index} of priority){if(!remaining)break;allocated[index]++;remaining--;}
 return allocated.map(value=>value/100);
}
export function validateConversion(inputs:ConversionInput[],outputs:ConversionOutput[]){
 if(!inputs.length||!outputs.length)throw new OperationError("Add at least one input and one output product.");
 if(inputs.length+outputs.length>200)throw new OperationError("Use at most 200 conversion lines per document.");
 if(inputs.some(row=>!row.itemId||!row.unitId||!Number.isFinite(row.quantity)||row.quantity<=0))throw new OperationError("Choose an input product, unit and a quantity greater than zero on every line.");
 if(new Set(inputs.map(row=>row.itemId)).size!==inputs.length)throw new OperationError("Combine duplicate input products into one line.");
 for(const [index,row]of outputs.entries()){
  const label=`Output row ${index+1}${row.newName?.trim()?` (${row.newName.trim()})`:""}`;
  if(!row.itemId&&!row.newName?.trim())throw new OperationError(`${label}: choose an existing product or enter a new product name.`);
  if(!row.unitId)throw new OperationError(`${label}: choose a stock unit.`);
  if(!Number.isFinite(row.quantity)||row.quantity<=0)throw new OperationError(`${label}: enter a positive quantity.`);
  if(!Number.isFinite(row.salesRate)||row.salesRate<0)throw new OperationError(`${label}: selling rate must be zero or more.`);
 }
 if(outputs.some(row=>inputs.some(input=>input.itemId===row.itemId)))throw new OperationError("Use a different output product. A change of unit for the same product belongs in its unit rules.");
 const keys=outputs.map(row=>row.itemId||`new:${row.newName!.trim().toLowerCase()}`);
 if(new Set(keys).size!==outputs.length)throw new OperationError("Combine duplicate output products into one line.");
 conversionCostShares(0,outputs.map(row=>row.costShare));
}
