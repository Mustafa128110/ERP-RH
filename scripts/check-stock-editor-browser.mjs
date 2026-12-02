// Real editor, isolated data/actions: exercises thousands of products without DB writes.
import assert from 'node:assert/strict';
import http from 'node:http';
import {createRequire} from 'node:module';
import {readFileSync,readdirSync,mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
const require=createRequire(import.meta.url),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const out=resolve('db-export/stock-editor-browser');mkdirSync(out,{recursive:true});
const entry=`
import React from 'react';import {createRoot} from 'react-dom/client';
import {StockSheet} from './components/modules/StockSheet';
import {ChannelProvider} from './components/layout/ChannelProvider';import {ColumnSizing} from './components/layout/ColumnSizing';
import {setClientUserId,scopedDraftKey} from './lib/client-user';import {readDraft,clearDraft} from './lib/draft';
setClientUserId('stock-editor-fixture');
window.fixture={unitOptions:[{id:'each',name:'Each'}],locationOptions:[{id:'warehouse',name:'Warehouse'}],supplierOptions:[],ruleOptions:Array.from({length:20},(_,i)=>({id:'rule-'+i,name:'Rule '+i})),rows:Array.from({length:2000},(_,i)=>({id:'10000000-0000-0000-0000-'+String(i+1).padStart(12,'0'),_revision:'1',companyId:'company',name:'Product '+String(i+1).padStart(4,'0'),sku:'SKU-'+i,urduName:null,categoryId:null,categoryName:null,brandId:null,brandName:null,baseUnitId:'each',taxable:false,isActive:true,ruleIds:i===0?['rule-1']:[],stock:[{locationId:'warehouse',location:'Warehouse',unitId:'each',unit:'Each',onHand:i}]}))};
const source=window.fixture.rows.map(row=>({id:row.id,name:row.name,onHand:'10 Each',rate1:'10',rate2:'9',rate3:'8',salesRate:'12'}));
let root;
window.openSheet=()=>{root?.unmount();root=createRoot(document.getElementById('root'));root.render(<ChannelProvider channels={[{id:'counter',name:'Counter',isActive:true}]} selected='counter'><ColumnSizing/>{React.createElement(StockSheet,{source,categoryOptions:[],brandOptions:[],onClose:()=>{window.closed=true;root.render(<p>Editor closed</p>);}})}</ChannelProvider>);};
window.readSheetDraft=()=>readDraft(scopedDraftKey('stock-sheet'));
window.clearSheetDraft=()=>clearDraft(scopedDraftKey('stock-sheet'));
`;
const bundle=await build({stdin:{contents:entry,loader:'tsx',resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',jsx:'automatic',plugins:[{name:'fixtures',setup(builder){
 builder.onResolve({filter:/^@\/lib\/(actions|client-actions)\//},args=>({path:args.path,namespace:'actions'}));
 builder.onLoad({filter:/.*/,namespace:'actions'},()=>({contents:`export async function getProductsForEdit(){return window.fixture;}export async function saveStockSheet(rows,meta){window.saved={rows,meta};return {success:true};}`,loader:'js'}));
 builder.onResolve({filter:/^next\/(navigation|link)$/},args=>({path:args.path,namespace:'next'}));
 builder.onLoad({filter:/.*/,namespace:'next'},args=>({resolveDir:process.cwd(),contents:args.path.endsWith('link')?'import React from "react";export default function Link(p){return React.createElement("a",p)}':'export const useRouter=()=>({refresh(){},push(){},replace(){}}),usePathname=()=>"/inventory/stock",useSearchParams=()=>new URLSearchParams();'}));
}}]});
const css=readdirSync('.next/static',{recursive:true}).filter(file=>String(file).endsWith('.css')).map(file=>readFileSync(join('.next/static',file),'utf8')).join('\n');
const server=http.createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/app.js'?'text/javascript':req.url==='/app.css'?'text/css':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:req.url==='/app.css'?css:'<!doctype html><html><head><link rel="stylesheet" href="/app.css"><style>html,body{margin:0;height:100%}#root{height:100vh;display:flex;flex-direction:column;padding:12px;box-sizing:border-box}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>');});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true,...(process.env.ERP_BROWSER_EXECUTABLE?{executablePath:process.env.ERP_BROWSER_EXECUTABLE}:{})});
const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',error=>errors.push(error.message));
try{
 await page.goto(`http://127.0.0.1:${server.address().port}`);
 await page.evaluate(()=>window.clearSheetDraft());
 const start=performance.now();await page.evaluate(()=>window.openSheet());
 await page.getByLabel('Product name: Product 0001',{exact:true}).waitFor({timeout:60000});
 const opening=performance.now()-start,mounted=await page.locator('tbody tr[data-row-index]').count();
 const typingStart=performance.now();await page.getByLabel('Sales rate: Product 0001',{exact:true}).fill('123.45');
 await page.getByRole('button',{name:'Save page (1)',exact:true}).waitFor();
 const measurements={optimized:{openingMs:Math.round(opening),editingMs:Math.round(performance.now()-typingStart),mountedRows:mounted}};
 assert.ok(measurements.optimized.mountedRows<70,'large stock sheets must mount a small window of editors');console.log(JSON.stringify(measurements));
 // Paste spans hundreds of rows which have never been mounted.
 await page.getByLabel('Sales rate: Product 0001',{exact:true}).evaluate(input=>{const data=new DataTransfer();data.setData('text/plain',Array.from({length:500},(_,i)=>String(100+i)).join('\n'));input.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,clipboardData:data}));});
 await page.getByRole('button',{name:'Save page (500)',exact:true}).waitFor();console.log('500-row paste passed');
 await page.getByLabel('Sales rate: Product 0001',{exact:true}).click();
 await page.keyboard.press('Shift+ArrowDown');await page.keyboard.press('Shift+ArrowDown');
 const copied=await page.evaluate(()=>{const data=new DataTransfer();document.activeElement.dispatchEvent(new ClipboardEvent('copy',{bubbles:true,clipboardData:data}));return data.getData('text/plain');});
 assert.equal(copied,'100\n101\n102','shift selection copies the complete logical block');
 await page.getByLabel('Sales rate: Product 0001',{exact:true}).click();
 await page.getByLabel('Sales rate: Product 0003',{exact:true}).click({modifiers:['Control']});
 await page.getByLabel('Sales rate: Product 0003',{exact:true}).evaluate(input=>{const data=new DataTransfer();data.setData('text/plain','777');input.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,clipboardData:data}));});
 assert.equal(await page.getByLabel('Sales rate: Product 0001',{exact:true}).inputValue(),'777');assert.equal(await page.getByLabel('Sales rate: Product 0002',{exact:true}).inputValue(),'101');
 await page.locator('[data-list]').evaluate(list=>{list.scrollTop=list.scrollHeight;});
 await page.getByLabel('Product name: Product 2000',{exact:true}).waitFor();
 await page.locator('[data-list]').evaluate(list=>{list.scrollTop=0;});
 // Keyboard navigation must cross the mounted window in either direction.
 await page.getByLabel('Product name: Product 0001',{exact:true}).focus();
 for(let i=0;i<70;i++)await page.keyboard.press('ArrowDown');
 await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Product name: Product 0071');
 await page.getByLabel('Product name: Product 0071',{exact:true}).fill('Renamed product');
 // All records are searchable, including the last product outside the window.
 await page.getByRole('button',{name:'Find a product to edit…',exact:true}).click();await page.getByPlaceholder('Find a product to edit…').fill('Product 2000');
 await page.getByLabel('Sales rate: Product 2000',{exact:true}).fill('999');
 await page.getByRole('button',{name:'Close editor · keep draft',exact:true}).click();
 const draft=await page.evaluate(()=>window.readSheetDraft());
 assert.equal(draft.rows.length,501);assert.equal(draft.rows.find(row=>row.name==='Product 0500').salesRate,'599');
 assert.equal(draft.rows.find(row=>row.name==='Product 2000').salesRate,'999');assert.ok(draft.rows.some(row=>row.name==='Renamed product'));
 // Closing immediately must flush the debounce, and resume keeps those edits.
 await page.evaluate(()=>{window.fixture.ruleOptions=window.fixture.ruleOptions.filter(rule=>rule.id!=='rule-1');window.openSheet();});await page.getByRole('button',{name:'Resume draft',exact:true}).click();
 await page.getByRole('button',{name:'Save page (501)',exact:true}).click();await page.waitForFunction(()=>!!window.saved);
 const saved=await page.evaluate(()=>window.saved);assert.equal(saved.rows.length,501);assert.equal(saved.rows.find(row=>row.name==='Product 0500').salesRate,'599');assert.deepEqual(saved.rows.find(row=>row.name==='Product 0001').ruleIds,[],'resuming a draft cannot restore a deleted unit rule');
 assert.equal(await page.evaluate(()=>window.readSheetDraft()),null,'successful save does not recreate a cleared draft on unmount');
 assert.deepEqual(errors,[]);writeFileSync(join(out,'performance.json'),JSON.stringify(measurements,null,2));console.log(JSON.stringify({products:2000,measurements,fullSheetPaste:'passed',keyboard:'passed',search:'passed',draftRecovery:'passed',save:'passed'}));
}catch(error){await page.screenshot({path:join(out,'failure.png'),fullPage:true});console.error(JSON.stringify({errors,alerts:await page.locator('[role=alert]').allTextContents()}));throw error;}finally{await browser.close();server.close();}
