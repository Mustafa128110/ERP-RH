import type {ColumnDef,Row} from "./table";

export type GridCell={row:number;column:number};
export type GridRange={start:GridCell;end:GridCell};
export type TableCellChange={id:string;key:string;value:string};
export function gridBounds(range:GridRange){return {top:Math.min(range.start.row,range.end.row),bottom:Math.max(range.start.row,range.end.row),left:Math.min(range.start.column,range.end.column),right:Math.max(range.start.column,range.end.column)};}
export function gridClipboard(rows:Row[],columns:ColumnDef[],range:GridRange):string{
 const {top,bottom,left,right}=gridBounds(range);
 return rows.slice(top,bottom+1).map(row=>columns.slice(left,right+1).map(column=>String(row[column.key]??"")).join("\t")).join("\n");
}
// Operates on the full filtered sheet, including rows outside the DOM window.
export function gridPaste(rows:Row[],columns:ColumnDef[],idKey:string,editableKeys:readonly string[],range:GridRange,text:string):TableCellChange[]{
 const values=text.replace(/\r\n?/g,"\n").replace(/\n$/,"").split("\n").map(line=>line.split("\t"));
 const {top,bottom,left,right}=gridBounds(range),fill=values.length===1&&values[0].length===1;
 const changes:TableCellChange[]=[];
 for(let r=top;r<=Math.min(rows.length-1,fill?bottom:top+values.length-1);r++){
  for(let c=left;c<=Math.min(columns.length-1,fill?right:left+values[r-top].length-1);c++){
   const key=columns[c].key;
   if(editableKeys.includes(key))changes.push({id:String(rows[r][idKey]),key,value:fill?values[0][0]:values[r-top][c-left]});
  }
 }
 return changes;
}
