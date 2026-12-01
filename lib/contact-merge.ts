import type {CommandValue} from "./command-protocol";

const uuid=/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
// Merge selections are JSON inside FormData. Reading only revision keys drops
// contacts that were never opened individually, as older saved merges did.
export function contactMergeIds(args:CommandValue[]):string[]|null{
 const form=args.find(arg=>arg&&typeof arg==="object"&&!Array.isArray(arg)&&Array.isArray(arg.$form));
 if(!form||typeof form!=="object"||Array.isArray(form)||!Array.isArray(form.$form))return null;
 const fields=form.$form;
 const field=(name:string)=>fields.find(pair=>Array.isArray(pair)&&pair[0]===name);
 const selected=field("contactIds"),survivor=field("survivorId");
 if(!Array.isArray(selected)||typeof selected[1]!=="string"||!Array.isArray(survivor)||typeof survivor[1]!=="string")return null;
 try{
  const parsed:unknown=JSON.parse(selected[1]);
  if(!Array.isArray(parsed)||parsed.some(id=>typeof id!=="string"||!uuid.test(id)))return null;
  const ids=[...new Set(parsed as string[])];
  return ids.length>=2&&ids.includes(survivor[1])?ids:null;
 }catch{return null;}
}

export function contactMergeRevisions(ids:string[],candidates:readonly {id:string;_revision:string}[]):Record<string,string>|null{
 if(new Set(ids).size<2)return null;
 const byId=new Map(candidates.map(row=>[row.id,row._revision]));
 if(ids.some(id=>!/^\d+$/.test(byId.get(id)??"")))return null;
 return Object.fromEntries(ids.map(id=>[`contacts:${id}`,byId.get(id)!]));
}
