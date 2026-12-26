import { z } from 'zod';
import { getEbayCredentials, getValidEbayAccessToken, parseVerifyAddItemResponse, tradingCall } from '../../ebay';
import { boxBuddyPlan, fingerprint, getVariantXml, parseSnapshot, reviseXml, verifyPlan } from '../../ebay-variant-revision';
import prisma from '../../prisma';
import { shopify } from '../../shopify/client';
import { registerTool } from '../registry';

const inputSchema=z.object({itemId:z.string().regex(/^\d{9,20}$/),newQuantity:z.number().int().min(1).max(1000)}).strict();
const props={itemId:{type:'string',description:'Existing eBay Box Buddy item ID'},newQuantity:{type:'integer',minimum:1,maximum:1000,description:'Available pack quantity for new variations only'}};
async function live(userEmail:string,itemId:string,newQuantity:number) {
  const connection=await prisma.ebayConnection.findUnique({where:{userEmail},select:{ebayUsername:true,ebayUserId:true}});
  const credentials=await getEbayCredentials();
  if(!credentials||!connection?.ebayUsername) throw new Error('Connect your eBay seller account in LotLister first');
  const token=await getValidEbayAccessToken(userEmail);
  async function call(name:string,xml:string) {
    const response=await tradingCall(credentials!,token,name,xml);
    const result=parseVerifyAddItemResponse(response.text);
    if(response.status!==200||!result.ok) throw new Error(result.errors.join('; ')||`eBay HTTP ${response.status}`);
    return response.text;
  }
  const read=async()=>parseSnapshot(await call('GetItem',getVariantXml(itemId)),itemId,connection.ebayUsername!);
  const product=await shopify.productForListing({handle:'box-buddy-card-box-dividers'});
  const plan=boxBuddyPlan(await read(),product,newQuantity);
  return {plan,read,call};
}
registerTool({name:'ebay_box_buddy_variants_preview',description:'Read the existing active Box Buddy eBay listing and compare its exact pack, color and wall variations to Shopify. Preview only, no writes. Retire obsolete 15/30 packs by setting availability to zero; add missing 20/200 packs, correct live prices, preserve existing quantities and listing ID. Obtain explicit seller agreement to the exact preview before applying.',effect:'read',inputSchema:{type:'object',properties:props,required:['itemId','newQuantity'],additionalProperties:false},async handler(ctx,args){
  const {itemId,newQuantity}=inputSchema.parse(args);
  const {plan}=await live(ctx.accountId,itemId,newQuantity);
  return {itemId,newQuantity,previewFingerprint:fingerprint(plan),changes:plan.changes,desired:plan.desired,listingTitle:plan.snapshot.title,unchanged:plan.desired.length-plan.changes.filter(c=>c.kind!=='retire').length};
}});
registerTool({name:'ebay_box_buddy_variants_apply',description:'Apply the exact seller-approved Box Buddy variation preview only. Requires the same itemId, newQuantity, previewFingerprint and explicit sellerApproved true. Rebuilds from current eBay/Shopify state and refuses stale changes. Never ends, relists, edits orders, changes unrelated listings or changes images, shipping, returns or description. Reads back every purchasable variation.',effect:'listing',idempotent:true,openWorld:true,inputSchema:{type:'object',properties:{...props,previewFingerprint:{type:'string'},sellerApproved:{type:'boolean',const:true}},required:['itemId','newQuantity','previewFingerprint','sellerApproved'],additionalProperties:false},async handler(ctx,args){
  const {itemId,newQuantity,previewFingerprint}=inputSchema.extend({previewFingerprint:z.string().regex(/^[0-9a-f]{64}$/),sellerApproved:z.literal(true)}).parse(args);
  const {plan,read,call}=await live(ctx.accountId,itemId,newQuantity);
  if(!plan.changes.length)return {verified:verifyPlan(plan,plan.snapshot).length===0,alreadyMatches:true,itemId};
  if(fingerprint(plan)!==previewFingerprint)throw new Error('Listing or Shopify changed since preview; review a new preview before revising');
  let error:string|null=null;
  try{await call('ReviseFixedPriceItem',reviseXml(plan));}catch(e){error=e instanceof Error?e.message:'Revision response unavailable';}
  const after=await read();
  const problems=verifyPlan(plan,after);
  return {itemId,verified:problems.length===0,problems,error,rows:after.rows};
}});
