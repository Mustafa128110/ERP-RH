"use client";
import {useLayoutEffect,useRef,type RefObject,type KeyboardEvent,type MouseEvent,type ClipboardEvent} from "react";
import type {ColumnDef,Row} from "@/lib/table";
import {gridBounds,gridClipboard,gridPaste,type GridCell,type GridRange,type TableCellChange} from "@/lib/table-grid";
import {gridKeyDown} from "./grid-keys";

export function useEditableTableGrid({rows,columns,idKey,editableKeys,onChange,body,scrollToRow,onSave,scope}:{rows:Row[];columns:ColumnDef[];idKey:string;editableKeys:readonly string[];onChange?: (changes:TableCellChange[])=>void;body:RefObject<HTMLTableSectionElement|null>;scrollToRow:(index:number)=>void;onSave?:()=>void;scope?:string}){
 const selection=useRef<GridRange|null>(null),individual=useRef(new Set<string>()),focusFrame=useRef(0),previousScope=useRef(scope);
 const cellKey=(cell:GridCell)=>`${cell.row}:${cell.column}`;
 function selectedIndividuals(){return [...individual.current].map(key=>{const [row,column]=key.split(":").map(Number);return {row,column};}).sort((a,b)=>a.row-b.row||a.column-b.column);}
 function pasteChanges(cell:GridCell,text:string){
  const selected=selectedIndividuals();
  if(selected.length&& !/[\t\r\n]/.test(text))return selected.flatMap(cell=>gridPaste(rows,columns,idKey,editableKeys,{start:cell,end:cell},text));
  const start=selected[0]??cell;
  return gridPaste(rows,columns,idKey,editableKeys,selected.length?{start,end:start}:selection.current??{start:cell,end:cell},text);
 }
 function position(target:EventTarget|null):GridCell|null{
  if(!(target instanceof HTMLElement))return null;
  const cell=target.closest("td"),row=cell?.closest<HTMLTableRowElement>("tr[data-row-index]");
  return cell&&row?{row:Number(row.dataset.rowIndex),column:cell.cellIndex}:null;
 }
 function paint(){
  if(!onChange)return;
  const selected=selection.current,bounds=selected?gridBounds(selected):null;
  const multiple=bounds&&(bounds.top!==bounds.bottom||bounds.left!==bounds.right);
  for(const row of body.current?.querySelectorAll<HTMLTableRowElement>("tr[data-row-index]")??[]){
   const index=Number(row.dataset.rowIndex);
   for(const cell of row.cells){
    const input=cell.querySelector("input,select,textarea");
    if(individual.current.size?individual.current.has(cellKey({row:index,column:cell.cellIndex})):multiple&&index>=bounds.top&&index<=bounds.bottom&&cell.cellIndex>=bounds.left&&cell.cellIndex<=bounds.right)input?.setAttribute("data-cell-selected","true");
    else input?.removeAttribute("data-cell-selected");
   }
  }
 }
 // Scrolling replaces DOM rows. Reapply the logical selection to its new window.
 useLayoutEffect(()=>{if(previousScope.current!==scope){selection.current=null;individual.current.clear();previousScope.current=scope;}paint();});
 useLayoutEffect(()=>()=>cancelAnimationFrame(focusFrame.current),[]);
 function focus(cell:GridCell){
  cancelAnimationFrame(focusFrame.current);
  const find=()=>body.current?.querySelector<HTMLTableRowElement>(`tr[data-row-index="${cell.row}"]`)?.cells[cell.column]?.querySelector<HTMLElement>("input,select,textarea");
  const mounted=find();
  if(mounted){mounted.focus();return;}
  scrollToRow(cell.row);
  let attempts=0;
  const retry=()=>{const input=find();if(input){input.focus();paint();}else if(++attempts<20)focusFrame.current=requestAnimationFrame(retry);};
  focusFrame.current=requestAnimationFrame(retry);
 }
 function onMouseDown(event:MouseEvent<HTMLTableSectionElement>){
  const cell=position(event.target);if(!cell)return;
  if(event.ctrlKey||event.metaKey){
   event.preventDefault();
   if(!individual.current.size&&selection.current){const bounds=gridBounds(selection.current);for(let r=bounds.top;r<=bounds.bottom;r++)for(let c=bounds.left;c<=bounds.right;c++)individual.current.add(cellKey({row:r,column:c}));}
   const key=cellKey(cell);if(individual.current.has(key))individual.current.delete(key);else individual.current.add(key);
   selection.current={start:cell,end:cell};focus(cell);
  }else if(event.shiftKey&&selection.current){event.preventDefault();individual.current.clear();selection.current={start:selection.current.start,end:cell};focus(cell);}
  else{individual.current.clear();selection.current={start:cell,end:cell};}
  paint();
 }
 function onKeyDown(event:KeyboardEvent<HTMLTableSectionElement>){
  if(event.defaultPrevented)return;
  const cell=position(event.target),input=event.target;
  if(!cell||!(input instanceof HTMLInputElement||input instanceof HTMLSelectElement||input instanceof HTMLTextAreaElement))return;
  if(event.key==="Delete"||(event.key==="Backspace"&&(event.ctrlKey||event.metaKey))){
   if(input instanceof HTMLInputElement&&["checkbox","radio"].includes(input.type))return;
   event.preventDefault();onChange?.(pasteChanges(cell,""));return;
  }
  const horizontal=event.key==="ArrowLeft"||event.key==="ArrowRight";
  if(!horizontal&&!['ArrowUp','ArrowDown','Enter','Tab'].includes(event.key)){gridKeyDown(event,body,onSave);return;}
  if(event.key==="Enter"&&(event.ctrlKey||event.metaKey)){gridKeyDown(event,body,onSave);return;}
  if(input instanceof HTMLSelectElement&&!horizontal&&event.key!=="Enter"&&event.key!=="Tab")return;
  if(horizontal&&!event.shiftKey&&!(input instanceof HTMLSelectElement)&&input.selectionStart!==null){
   if(event.key==="ArrowLeft"?input.selectionStart!==0:input.selectionEnd!==input.value.length)return;
  }
  const direction=event.key==="ArrowUp"||event.key==="ArrowLeft"||event.key==="Tab"&&event.shiftKey?-1:1;
  let next={...cell};
  if(horizontal||event.key==="Tab"){
   do{next.column+=direction;
    if(event.key==="Tab"&&(next.column<0||next.column>=columns.length)){next.row+=direction;next.column=direction>0?0:columns.length-1;}
   }while(next.row>=0&&next.row<rows.length&&next.column>=0&&next.column<columns.length&&!editableKeys.includes(columns[next.column].key));
  }else next={row:cell.row+direction,column:cell.column};
  if(next.row<0||next.row>=rows.length||next.column<0||next.column>=columns.length)return;
  event.preventDefault();
  const extend=event.shiftKey&&event.key!=="Tab";
  individual.current.clear();
  selection.current={start:extend?(selection.current?.start??cell):next,end:next};
  focus(next);paint();
 }
 function onCopy(event:ClipboardEvent<HTMLTableSectionElement>){
  const separate=selectedIndividuals();
  if(separate.length>1){event.preventDefault();let previous=-1;const lines:string[]=[];for(const cell of separate){if(cell.row!==previous){lines.push("");previous=cell.row;}lines[lines.length-1]+=(lines.at(-1)?"\t":"")+String(rows[cell.row]?.[columns[cell.column]?.key]??"");}event.clipboardData.setData("text/plain",lines.join("\n"));return;}
  const selected=selection.current;if(!selected)return;
  if(selected.start.row===selected.end.row&&selected.start.column===selected.end.column)return;
  event.preventDefault();event.clipboardData.setData("text/plain",gridClipboard(rows,columns,selected));
 }
 function onPaste(event:ClipboardEvent<HTMLTableSectionElement>){
  const cell=position(event.target);if(!cell)return;
  const text=event.clipboardData.getData("text/plain");if(!text)return;
  event.preventDefault();onChange?.(pasteChanges(cell,text));
 }
 return {onMouseDown,onKeyDown,onCopy,onPaste};
}
