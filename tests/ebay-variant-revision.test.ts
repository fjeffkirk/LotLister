import { describe, it, expect } from 'vitest';
import { boxBuddyPlan, fingerprint, parseSnapshot, reviseXml, verifyPlan, type Row, type Snapshot } from '../lib/ebay-variant-revision';
import type { ShopifyListingProduct } from '../lib/ebay-shopify-listing';
const walls=['Standard / Single-Wall Box','Thick / Double-Wall Box'];
const colors=['Black','Blue','White','Orange','Red'];
const options=(pack:string,color:string,wall:string)=>({'Pack Size':color==='Black'?pack:`${pack} - ${color}`,'Box Compatibility':wall});
const product={handle:'box-buddy-card-box-dividers',status:'ACTIVE',currency:'USD',variants:['20','50','100','200'].flatMap(pack=>colors.flatMap(color=>walls.map(wall=>({price:Number(pack)+.99,sku:'',options:[{name:'Pack Size',value:pack},{name:'Color',value:color},{name:'Box Compatibility',value:wall}]}))))} as ShopifyListingProduct;
const current:Snapshot={itemId:'267766288740',title:'Box Buddy',seller:'obd-collectibles',names:['Box Compatibility','Pack Size'],rows:['15','30','50','100'].flatMap(pack=>colors.flatMap(color=>walls.map(wall=>({options:options(pack,color,wall),price:Number(pack)+3.99,sku:'',available:97,sold:5}))))};
const ref=(snapshot=current)=>boxBuddyPlan(snapshot,product,200);
describe('Box Buddy live revision',()=>{
  it('retires exactly 20 obsolete options while preserving 20 existing options and adding 20',()=>{
    const p=ref();expect(p.changes.filter(x=>x.kind==='retire')).toHaveLength(20);expect(p.changes.filter(x=>x.kind==='add')).toHaveLength(20);expect(p.changes.filter(x=>x.kind==='price')).toHaveLength(20);
    expect(p.desired.filter(r=>r.available===97)).toHaveLength(20);expect(p.desired.filter(r=>r.available===200)).toHaveLength(20);
    const xml=reviseXml(p);expect(xml).toContain('<ItemID>267766288740</ItemID>');expect(xml.match(/<Quantity>0<\/Quantity>/g)).toHaveLength(20);expect(xml).not.toMatch(/<Delete>|<Shipping|<Description>|<EndItem|<Relist/);
  });
  it('rejects unknown variants and stale or partial readback',()=>{
    const bad={...current,rows:[...current.rows,{...current.rows[0],options:options('80','Blue',walls[0])}]};expect(()=>ref(bad)).toThrow('Unexpected');
    const p=ref();expect(verifyPlan(p,current).length).toBeGreaterThan(0);
    const rows:Row[]=[...p.desired,...p.changes.filter(c=>c.kind==='retire').map(c=>c.after)];const after={...current,rows};expect(verifyPlan(p,after)).toEqual([]);expect(ref(after).changes).toEqual([]);expect(fingerprint(p)).not.toBe(fingerprint(ref(after)));
  });
  it('reads exact SKU-less specifics and subtracts sold from returned quantity',()=>{
    const xml=`<GetItemResponse><Item><ItemID>${current.itemId}</ItemID><Seller><UserID>obd-collectibles</UserID></Seller><Title>Box Buddy</Title><ListingType>FixedPriceItem</ListingType><SellingStatus><ListingStatus>Active</ListingStatus></SellingStatus><Variations><Variation><StartPrice currencyID="USD">42.99</StartPrice><Quantity>100</Quantity><SellingStatus><QuantitySold>2</QuantitySold></SellingStatus><VariationSpecifics><NameValueList><Name>Pack Size</Name><Value>30</Value></NameValueList><NameValueList><Name>Box Compatibility</Name><Value>Thick / Double-Wall Box</Value></NameValueList></VariationSpecifics></Variation></Variations></Item></GetItemResponse>`;
    expect(parseSnapshot(xml,current.itemId,current.seller).rows[0]).toMatchObject({available:98,sold:2,price:42.99,sku:'',options:options('30','Black',walls[1])});expect(()=>parseSnapshot(xml,current.itemId,'other')).toThrow('ownership');
  });
});
