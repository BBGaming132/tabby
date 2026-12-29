import {csvRows,MAX_IMPORT_CHARS,MAX_IMPORT_ROWS} from './imports.ts';
import {isValidDate,parseMoney} from './ledger.ts';
export const MOVEMENT_KINDS=['card_payment','transfer','refund','credit','other'] as const;
export type MovementKind=typeof MOVEMENT_KINDS[number];
export type MovementDirection='in'|'out'|'internal';
export const MOVEMENT_LABELS:Record<MovementKind,string>={card_payment:'Card payment',transfer:'Transfer',refund:'Refund',credit:'Credit',other:'Other movement'};
export type MovementRow={date:string;title:string;amount:number;kind:MovementKind;direction:MovementDirection};
export type PersonalMovement=MovementRow&{id:string;batchId:string;status:'active'|'void';createdAt?:string};
const fields=['date','description','amount_usd','type','direction'];
const sensitive=/\d{9,}|(?:\d[ -]?){12,}|(?:acct|account|card|routing)\s*(?:(?:number|ending|ending in|last 4)\s*)?[#x*•:-]*\s*\d{4,}|[xX*•]{3,}\s*\d{4,}/i;
export function validateMovementRow(row:MovementRow):void{
 if(!isValidDate(row.date)||row.date<'1900-01-01'||row.date>'2200-12-31')throw Error('Choose a valid YYYY-MM-DD date.');
 if(typeof row.title!=='string'||!row.title.trim()||row.title.length>120||/[\u0000-\u001f\u007f]|^[=+@-]/.test(row.title.trim())||sensitive.test(row.title))throw Error('Use a short nonsensitive description without account or card identifiers.');
 if(!Number.isInteger(row.amount)||row.amount<1||row.amount>100_000_000)throw Error('Use a positive USD magnitude in integer cents.');
 if(!MOVEMENT_KINDS.includes(row.kind)||!['in','out','internal'].includes(row.direction))throw Error('Explicitly select movement type and direction.');
 if(row.kind==='card_payment'&&row.direction!=='out'||(row.kind==='refund'||row.kind==='credit')&&row.direction!=='in')throw Error('Card payments are outgoing; refunds and credits are incoming. Review the movement type.');
}
export function movementFromFields(date:string,title:string,amount:string,kind:string,direction:string):MovementRow{const row={date:date.trim(),title:title.trim(),amount:parseMoney(amount),kind:kind as MovementKind,direction:direction as MovementDirection};validateMovementRow(row);return row;}
export function parseMovements(source:string):MovementRow[]{
 if(source.length>MAX_IMPORT_CHARS)throw Error('Choose a small CSV of 1–100 reviewed movements.');const rows=csvRows(source.replace(/^\uFEFF/,''));const head=rows.shift()?.map(s=>s.trim().toLowerCase())||[];
 if(head.length!==fields.length||new Set(head).size!==head.length||!fields.every(f=>head.includes(f)))throw Error('Use exactly date,description,amount_usd,type,direction.');if(rows.length<1||rows.length>MAX_IMPORT_ROWS)throw Error('Choose 1–100 informational movements.');
 return rows.map((cells,i)=>{try{if(cells.length!==head.length)throw Error('Column count differs from header.');const x=Object.fromEntries(head.map((h,j)=>[h,cells[j]]));return movementFromFields(x.date,x.description,x.amount_usd,x.type,x.direction);}catch(e){throw Error(`Row ${i+1}: ${e instanceof Error?e.message:'Invalid movement.'}`);}});
}
const fingerprint=(m:MovementRow)=>JSON.stringify([m.date,m.amount,m.kind,m.direction,m.title.toLowerCase().trim().replace(/\s+/g,' ')]);
export function movementDuplicates(rows:MovementRow[],existing:PersonalMovement[]){const seen=new Set(existing.filter(m=>m.status==='active').map(fingerprint)),duplicates=new Set<number>();rows.forEach((row,i)=>{const k=fingerprint(row);if(seen.has(k))duplicates.add(i);seen.add(k);});return duplicates;}
export function validateMovementBatch(rows:MovementRow[],existing:PersonalMovement[]){if(!rows.length||rows.length>MAX_IMPORT_ROWS)throw Error('Select 1–100 reviewed movements.');rows.forEach(validateMovementRow);if(movementDuplicates(rows,existing).size)throw Error('Matching informational movement already exists. Refresh and review.');}
export function movementTotals(rows:PersonalMovement[]){return MOVEMENT_KINDS.map(kind=>({kind,rows:rows.filter(m=>m.kind===kind&&m.status==='active')})).map(({kind,rows})=>({kind,count:rows.length,amount:rows.reduce((sum,m)=>sum+m.amount,0)}));}
export function movementBatches(rows:PersonalMovement[]){const groups=new Map<string,PersonalMovement[]>();for(const row of rows){const g=groups.get(row.batchId)||[];g.push(row);groups.set(row.batchId,g);}return [...groups.entries()].map(([id,g])=>({id,rows:g,active:g.filter(r=>r.status==='active')}));}
export function movementCSV(rows:PersonalMovement[]){const cell=(v:string)=>`"${(/^[\s]*[=+\-@]|^[\t\r\n]/.test(v)?"'"+v:v).replace(/"/g,'""')}"`;return [['date','description','amount_usd','type','direction','status'],...rows.map(r=>[r.date,r.title,(r.amount/100).toFixed(2),r.kind,r.direction,r.status])].map(r=>r.map(cell).join(',')).join('\r\n')+'\r\n';}
