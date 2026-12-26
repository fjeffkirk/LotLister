import { xmlEscape, type ShopifyListingProduct } from './ebay-shopify-listing';
import { createHash } from 'node:crypto';

export type Row = { options: Record<string,string>; sku: string; price: number; available: number; sold: number };
export type Snapshot = { itemId: string; seller: string; title: string; rows: Row[]; names: string[] };
const ns = 'urn:ebay:apis:eBLBaseComponents';
const prefix = '<?xml version="1.0" encoding="utf-8"?>';
const block = (xml:string,name:string) => xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
const decode = (v:string) => v.replace(/&apos;/g,"'").replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
const tag = (xml:string,name:string) => decode(block(xml,name).trim());
const checkedId = (id:string) => { if (!/^\d{9,20}$/.test(id)) throw new Error('Invalid eBay listing ID'); return id; };
export const key = (o:Record<string,string>) => JSON.stringify(Object.entries(o).sort(([a],[b])=>a.localeCompare(b)));
export function getVariantXml(id:string) {
  return `${prefix}<GetItemRequest xmlns="${ns}"><ItemID>${checkedId(id)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics></GetItemRequest>`;
}
function parseOptions(xml:string) {
  const entries = [...xml.matchAll(/<NameValueList>([\s\S]*?)<\/NameValueList>/g)].map(m=>[tag(m[1],'Name'),tag(m[1],'Value')] as const);
  if (!entries.length || entries.some(([n,v])=>!n||!v) || new Set(entries.map(([n])=>n)).size!==entries.length) throw new Error('Missing or ambiguous variation specifics');
  return Object.fromEntries(entries);
}
export function parseSnapshot(xml:string,id:string,username:string):Snapshot {
  const item = block(xml,'Item');
  const seller = tag(block(item,'Seller'),'UserID');
  if (tag(item,'ItemID')!==id || !username || seller.toLowerCase()!==username.toLowerCase()) throw new Error('Listing ownership could not be verified');
  if (tag(block(item.replace(/<Variations>[\s\S]*?<\/Variations>/,''),'SellingStatus'),'ListingStatus')!=='Active' || tag(item,'ListingType')!=='FixedPriceItem') throw new Error('Not an active fixed-price item');
  const variations=block(item,'Variations');
  const rows=[...variations.matchAll(/<Variation>([\s\S]*?)<\/Variation>/g)].map(m=>{
    const row=m[1]; const p=row.match(/<StartPrice\b[^>]*currencyID=["']USD["'][^>]*>(\d+(?:\.\d{1,2})?)<\/StartPrice>/);
    const qty=tag(row,'Quantity'); const sold=tag(block(row,'SellingStatus'),'QuantitySold');
    if (!p || !/^\d+$/.test(qty) || !/^\d+$/.test(sold) || Number(qty)<Number(sold)) throw new Error('Missing USD price or quantity/sold count');
    return {options:parseOptions(block(row,'VariationSpecifics')),sku:tag(row,'SKU'),price:Number(p[1]),available:Number(qty)-Number(sold),sold:Number(sold)};
  });
  const names=Object.keys(rows[0]?.options??{}).sort();
  if (!rows.length || rows.some(r=>JSON.stringify(Object.keys(r.options).sort())!==JSON.stringify(names)) || new Set(rows.map(r=>key(r.options))).size!==rows.length) throw new Error('No unambiguous variation rows');
  return {itemId:id,seller,title:tag(item,'Title'),rows:rows.sort((a,b)=>key(a.options).localeCompare(key(b.options))),names};
}
export type Change = { kind:'retire'|'add'|'price'|'restore'; before:Row|null; after:Row };
export type Plan = { snapshot:Snapshot; desired:Row[]; changes:Change[] };
/** Only this explicitly mapped product is supported. Preserve eBay's existing two option dimensions and historical rows. */
export function boxBuddyPlan(snapshot:Snapshot,product:ShopifyListingProduct,newQuantity:number):Plan {
  if (product.handle!=='box-buddy-card-box-dividers'||product.status.toUpperCase()!=='ACTIVE'||product.currency!=='USD'||!/box buddy/i.test(snapshot.title)||snapshot.names.join('|')!=='Box Compatibility|Pack Size') throw new Error('Unsupported product or listing option schema');
  if (!Number.isInteger(newQuantity)||newQuantity<1||newQuantity>1000) throw new Error('Invalid new-variant quantity');
  const rows=new Map(snapshot.rows.map(r=>[key(r.options),r]));
  const desired=product.variants.map(v=>{
    const values=Object.fromEntries(v.options.map(o=>[o.name,o.value]));
    const pack=values['Pack Size'],color=values.Color,wall=values['Box Compatibility'];
    if (!['20','50','100','200'].includes(pack)||!['Black','Blue','White','Orange','Red'].includes(color)||!['Standard / Single-Wall Box','Thick / Double-Wall Box'].includes(wall)||!Number.isFinite(v.price)||v.price<=0) throw new Error('Unexpected Shopify variant');
    const options={'Pack Size':color==='Black'?pack:`${pack} - ${color}`,'Box Compatibility':wall};
    const existing=rows.get(key(options));
    return {options,price:v.price,sku:existing?.sku??v.sku??'',available:existing&&existing.available>0?existing.available:newQuantity,sold:existing?.sold??0};
  }).sort((a,b)=>key(a.options).localeCompare(key(b.options)));
  if (desired.length!==40||new Set(desired.map(r=>key(r.options))).size!==40) throw new Error('Shopify must have exactly the 40 current Box Buddy variants');
  const byKey=new Map(desired.map(r=>[key(r.options),r]));
  const changes:Change[]=[];
  for (const current of snapshot.rows) {
    if (!byKey.has(key(current.options))) {
      if (!/^(15|30)( - (Blue|White|Orange|Red))?$/.test(current.options['Pack Size']) || !['Standard / Single-Wall Box','Thick / Double-Wall Box'].includes(current.options['Box Compatibility'])) throw new Error('Unexpected existing eBay variant; refusing retirement');
      if (current.available>0) changes.push({kind:'retire',before:current,after:{...current,available:0}});
    }
  }
  for (const row of desired) {
    const existing=rows.get(key(row.options));
    if (!existing) changes.push({kind:'add',before:null,after:row});
    else if (existing.available!==row.available||existing.price!==row.price) changes.push({kind:existing.available===0?'restore':'price',before:existing,after:row});
  }
  return {snapshot,desired,changes};
}
function optionsXml(o:Record<string,string>) {return Object.entries(o).map(([n,v])=>`<NameValueList><Name>${xmlEscape(n)}</Name><Value>${xmlEscape(v)}</Value></NameValueList>`).join('');}
export function reviseXml(plan:Plan) {
  if (!plan.changes.length) throw new Error('No changes');
  const rows=plan.changes.map(({after:r})=>`<Variation>${r.sku?`<SKU>${xmlEscape(r.sku)}</SKU>`:''}<StartPrice currencyID="USD">${r.price.toFixed(2)}</StartPrice><Quantity>${r.available}</Quantity><VariationSpecifics>${optionsXml(r.options)}</VariationSpecifics></Variation>`).join('');
  const union=[...plan.snapshot.rows,...plan.desired];
  const sets=plan.snapshot.names.map(n=>`<NameValueList><Name>${xmlEscape(n)}</Name>${[...new Set(union.map(r=>r.options[n]))].map(v=>`<Value>${xmlEscape(v)}</Value>`).join('')}</NameValueList>`).join('');
  return `${prefix}<ReviseFixedPriceItemRequest xmlns="${ns}"><Item><ItemID>${checkedId(plan.snapshot.itemId)}</ItemID><Variations>${rows}<VariationSpecificsSet>${sets}</VariationSpecificsSet></Variations></Item></ReviseFixedPriceItemRequest>`;
}
export function fingerprint(plan:Plan) {return createHash('sha256').update(JSON.stringify(plan)).digest('hex');}
export function verifyPlan(plan:Plan,after:Snapshot) {
  const wanted=new Map(plan.desired.map(r=>[key(r.options),r]));
  const actual=new Map(after.rows.map(r=>[key(r.options),r]));
  const problems:string[]=[];
  if (after.itemId!==plan.snapshot.itemId||after.seller!==plan.snapshot.seller||after.title!==plan.snapshot.title) problems.push('Listing identity changed');
  for(const [k,r] of wanted) {const a=actual.get(k); if(!a||a.available<=0||a.price!==r.price||a.sku!==r.sku) problems.push(`Missing or incorrect ${k}`);}
  for(const [k,r] of actual) if(!wanted.has(k)&&r.available>0) problems.push(`Obsolete variation still purchasable: ${k}`);
  return problems;
}
