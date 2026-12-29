import type { Circle, Entry, Share } from './ledger.ts';
import { isValidDate,parseMoney,splitEqual,validateEntry } from './ledger.ts';
export const MAX_IMPORT_ROWS=100;
export const MAX_IMPORT_CHARS=150_000;
export type ImportRow={date:string;title:string;amount:number;vendor?:string;category?:string};
export type ImportEntry=ImportRow&{shares:Share[]};
export type ImportSelection={row:ImportRow;people:string[];selected:boolean};
const keys=['date','description','amount_usd','vendor','category'];
// Conservative explicit labels only; sign alone never proves a transaction is a purchase.
export function isExplicitNonExpense(description:string,vendor='',category=''):boolean {
 const pattern=/\b(?:credit[ -]?card payment|card (?:repayment|payment)|cc payment|payment (?:thank you|received)|thank you payment|(?:bank|balance|wire|ach|account) transfer|transfer (?:to|from)|cash (?:advance|withdrawal)|atm withdrawal|refund|reimbursement|pending transaction)\b/i;
 const categoryPattern=/^(?:payments?|transfers?|refunds?|credits?|reimbursements?|pending|balance transfers?|credit card payments?)$/i;
 return [description,vendor,category].some(v=>pattern.test(v))||categoryPattern.test(category.trim());
}
const likelySensitive=(s:string)=>/\d{9,}|(?:\d[ -]?){12,}|(?:acct|account|card|routing)\s*(?:(?:number|ending|ending in|last 4)\s*)?[#x*•:-]*\s*\d{4,}/i.test(s)||/[xX*•]{3,}\s*\d{4,}/.test(s);
const plain=(v:unknown,limit:number,field:string,required=false):string=>{
 if(v===undefined||v===null){if(required)throw Error(`${field} is required.`);return '';}
 if(typeof v!=='string')throw Error(`${field} must be text.`);
 const s=v.trim();if((required&&!s)||s.length>limit||/[\u0000-\u001f\u007f]/.test(s))throw Error(`${field} is invalid or too long.`);return s;
};
function rowFrom(raw:Record<string,unknown>):ImportRow{
 const date=plain(raw.date,10,'Date',true),title=plain(raw.description,120,'Description',true),amount=plain(raw.amount_usd,12,'Amount',true),vendor=plain(raw.vendor,120,'Vendor'),category=plain(raw.category,60,'Category');
 if(!isValidDate(date)||date<'1900-01-01'||date>'2200-12-31')throw Error('Date must be YYYY-MM-DD.');
 if(isExplicitNonExpense(title,vendor,category))throw Error('Explicit payments, transfers, refunds, reimbursements and pending transactions cannot be imported as expenses.');
 if([title,vendor,category].some(likelySensitive))throw Error('Remove account/card identifiers or long numeric identifiers from the selected text.');
 if(['=','+','-','@'].includes(title[0])||['=','+','-','@'].includes(vendor[0])||['=','+','-','@'].includes(category[0]))throw Error('Formula-like cells are not accepted.');
 const cents=parseMoney(amount);if(cents<1||cents>100_000_000)throw Error('Enter a positive USD expense between $0.01 and $1,000,000. Credits, transfers and payments must stay out of this import.');
 return {date,title,amount:cents,vendor:vendor||undefined,category:category||undefined};
}
/** Strict RFC4180-style reader including quoted commas and doubled quotes. No ambiguous sign or currency inference. */
export function csvRows(text:string):string[][] {
 const output:string[][]=[];let row:string[]=[],value='',quoted=false,afterQuote=false;
 const finishCell=()=>{row.push(value);value='';afterQuote=false;};
 const finishRow=()=>{finishCell();if(row.some(v=>v.trim()))output.push(row);row=[];if(output.length>MAX_IMPORT_ROWS+1)throw Error('Import at most 100 rows at once.');};
 for(let i=0;i<text.length;i++){
  const ch=text[i];
  if(quoted){if(ch==='"'){if(text[i+1]==='"'){value+='"';i++;}else{quoted=false;afterQuote=true;}}else value+=ch;continue;}
  if(ch==='"'&&!value&&!afterQuote){quoted=true;continue;}
  if(ch===','){finishCell();continue;}
  if(ch==='\n'||ch==='\r'){if(ch==='\r'&&text[i+1]==='\n')i++;finishRow();continue;}
  if(afterQuote||ch==='"')throw Error('Invalid CSV quoting. Export a clean CSV and try again.');
  value+=ch;
 }
 if(quoted)throw Error('Unclosed CSV quote.');if(value||row.length||afterQuote)finishRow();return output;
}
export function parseImport(text:string):ImportRow[]{
 if(text.length>MAX_IMPORT_CHARS)throw Error('The import is too large. Use at most 100 selected expenses.');
 const raw=text.replace(/^\uFEFF/,'').trim();if(!raw)throw Error('Paste a CSV or Tabby JSON envelope first.');
 let input:Record<string,unknown>[];
 if(raw.startsWith('{')){
  let parsed:unknown;try{parsed=JSON.parse(raw);}catch{throw Error('Invalid JSON. Paste a complete Tabby JSON envelope.');}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Invalid Tabby envelope.');
  const envelope=parsed as Record<string,unknown>;
  if(envelope.schema!=='tabby-expenses-v1'||!Array.isArray(envelope.entries)||Object.keys(envelope).some(k=>!['schema','entries'].includes(k)))throw Error('Use the tabby-expenses-v1 format.');
  input=envelope.entries.map((item,i)=>{if(!item||Array.isArray(item)||typeof item!=='object'||Object.keys(item).some(k=>!keys.includes(k)))throw Error(`Row ${i+1}: use only the approved expense fields.`);return item;});
 }else{
  const rows=csvRows(raw);const header=rows.shift()?.map(k=>k.trim().toLowerCase())||[];
  if(new Set(header).size!==header.length||header.some(k=>!keys.includes(k))||!keys.slice(0,3).every(k=>header.includes(k)))throw Error('CSV headers must be date,description,amount_usd and optionally vendor,category.');
  input=rows.map((cells,i)=>{if(cells.length!==header.length)throw Error(`Row ${i+1}: column count differs from header.`);return Object.fromEntries(header.map((h,j)=>[h,cells[j]]));});
 }
 if(!input.length||input.length>MAX_IMPORT_ROWS)throw Error('Import 1–100 selected expenses at a time.');
 return input.map((row,i)=>{try{return rowFrom(row);}catch(e){throw Error(`Row ${i+1}: ${e instanceof Error?e.message:'Invalid row.'}`);}});
}
export function fingerprint(row:ImportRow):string {return JSON.stringify([row.date,row.amount,row.title.toLowerCase().trim().replace(/\s+/g,' ')]);}
export function findDuplicates(rows:ImportRow[],entries:Entry[],payerId:string):Set<number>{
 const existing=new Set(entries.filter(e=>e.kind==='expense'&&e.status!=='void'&&e.payerId===payerId).map(fingerprint));const seen=new Set<string>();const duplicates=new Set<number>();
 rows.forEach((row,i)=>{const key=fingerprint(row);if(existing.has(key)||seen.has(key))duplicates.add(i);seen.add(key);});return duplicates;
}
export function prepareSelection(rows:ImportSelection[],circle:Circle,payerId:string):ImportEntry[]{
 if(!circle.members.some(p=>p.id===payerId))throw Error('Choose your own person in this circle first.');
 const selected=rows.filter(row=>row.selected);if(!selected.length||selected.length>MAX_IMPORT_ROWS)throw Error('Select 1–100 reviewed expenses.');
 if(findDuplicates(selected.map(x=>x.row),circle.entries,payerId).size)throw Error('An expense already exists or appears twice. Review the duplicate before importing.');
 return selected.map(({row,people})=>{const shares=splitEqual(row.amount,people);const entry={...row,shares};validateEntry({...entry,id:'draft',kind:'expense',status:'confirmed',payerId},circle.members);return entry;});
}
export function validateBatch(rows:ImportEntry[],circle:Circle,payerId:string){
 if(!rows.length||rows.length>MAX_IMPORT_ROWS)throw Error('Choose 1–100 expenses.');
 if(findDuplicates(rows,circle.entries,payerId).size)throw Error('A matching expense was already recorded. Refresh the preview before importing.');
 for(const row of rows){rowFrom({date:row.date,description:row.title,amount_usd:(row.amount/100).toFixed(2),vendor:row.vendor,category:row.category});validateEntry({...row,id:'draft',kind:'expense',status:'confirmed',payerId},circle.members);}
}
export function groupBatches(entries:Entry[]){
 const batches=new Map<string,Entry[]>();for(const e of entries){if(e.importBatchId){const group=batches.get(e.importBatchId)||[];group.push(e);batches.set(e.importBatchId,group);}}
 return [...batches.entries()].map(([id,rows])=>({id,rows,active:rows.filter(e=>e.status!=='void'),createdBy:rows[0].createdBy,createdAt:rows[0].createdAt||''})).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}
export const HANDOFF_PROMPT='Using only the specific posted USD expenses I explicitly select and permit you to help export in this chat, produce JSON only: {"schema":"tabby-expenses-v1","entries":[{"date":"YYYY-MM-DD","description":"short merchant/purpose","amount_usd":"12.34","vendor":"optional merchant","category":"optional category"}]}. Include positive expenses only; omit credits, refunds, transfers, repayments, pending charges, account/card numbers, IDs, balances, contact information, and unrelated expenses. Never assume which circle, payer, or split should be assigned. Do not send data to Tabby; I will review and paste the selection myself. If no specific expense selection has been approved, ask me first.';

export type CsvMapping={date:number;description:number;amount:number;vendor?:number;category?:number;dateFormat:'iso'|'mdy';expenseSign:'positive'|'negative'};
export function csvImportHeaders(text:string):string[]{
 if(text.length>MAX_IMPORT_CHARS)throw Error('Use a smaller file with at most 100 candidate expenses.');
 const parsed=csvRows(text.replace(/^\uFEFF/,''));const headings=parsed[0]||[];
 if(!headings.length||headings.length>40||headings.some(h=>!h.trim()||h.length>120||/[\u0000-\u001f]/.test(h)))throw Error('A bank CSV needs a simple header row of up to 40 columns.');
 return headings;
}
function mapAmount(raw:string){
 let s=raw.trim(),negative=false;if(/^\(.*\)$/.test(s)){negative=true;s=s.slice(1,-1).trim();}
 if(s.startsWith('-')){if(negative)throw Error('Invalid signed amount.');negative=true;s=s.slice(1).trim();}
 if(s.startsWith('$'))s=s.slice(1).trim();
 if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(s))throw Error('Invalid USD decimal or thousands separator.');
 const cents=parseMoney(s.replace(/,/g,''));return {cents,negative};
}
/** Maps a bank CSV in memory. Unmapped columns are never saved. The user must decide sign convention explicitly. */
export function parseMappedCSV(text:string,map:CsvMapping):{entries:ImportRow[];excluded:number;excludedNonExpenses:number}{
 const header=csvImportHeaders(text);const input=csvRows(text.replace(/^\uFEFF/,'')).slice(1);
 const fields=[map.date,map.description,map.amount,map.vendor,map.category].filter((i):i is number=>i!==undefined);
 if(fields.some(i=>!Number.isInteger(i)||i<0||i>=header.length)||new Set(fields).size!==fields.length)throw Error('Choose distinct date, description, and amount columns and optional merchant/category columns.');
 if(!['positive','negative'].includes(map.expenseSign)||!['iso','mdy'].includes(map.dateFormat))throw Error('Choose the date and expense-sign formats.');
 const entries:ImportRow[]=[];let excluded=0,excludedNonExpenses=0;
 for(const [i,cells] of input.entries()){
  try{
   if(cells.length!==header.length)throw Error('Column count differs from header.');
   const {cents,negative}=mapAmount(cells[map.amount]);if(cents===0||negative!==(map.expenseSign==='negative')){excluded++;continue;}
   if(isExplicitNonExpense(cells[map.description],map.vendor===undefined?'':cells[map.vendor],map.category===undefined?'':cells[map.category])){excludedNonExpenses++;continue;}
   let date=cells[map.date].trim();if(map.dateFormat==='mdy'){const m=/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date);if(!m)throw Error('Expected M/D/YYYY with a four-digit year.');date=`${m[3]}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}`;}
   entries.push(rowFrom({date,description:cells[map.description],amount_usd:(cents/100).toFixed(2),vendor:map.vendor===undefined?undefined:cells[map.vendor],category:map.category===undefined?undefined:cells[map.category]}));
  }catch(e){throw Error(`CSV row ${i+2}: ${e instanceof Error?e.message:'Invalid data.'}`);}
 }
 if(!entries.length)throw Error('No candidate expenses match the chosen sign. Check your bank CSV convention.');
 return {entries,excluded,excludedNonExpenses};
}
