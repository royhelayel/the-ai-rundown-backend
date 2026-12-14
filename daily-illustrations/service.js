import {withUsageContext,currentUsageContext} from '../usage-accounting.js';
import fs from 'node:fs';
import {createPaperCache} from './paper.js';
import {randomUUID} from 'node:crypto';
import {hash,normalize,prepareJobs,spendDay,verified} from '../daily-motion/source.js';
import {POLICY,FAMILIES,REVIEW_POLICY,styleKey,referenceFor,referenceHash,directionPrompt,validateDirection,familyPrompt,reviewPrompt,reviewFormat,validateReview} from './art-direction.js';
const VERSION=POLICY,BUCKET='daily-news-illustrations';
const regeneration=JSON.parse(fs.readFileSync(new URL('./regeneration-2026-11-02.json',import.meta.url),'utf8'));
const columns='category,day,time_slot,language,content,stories_content,briefing,briefing_sources,audit_result,user_id,shared_key';
export const artworkKey=styleKey;
const aliasPath=(meta,text)=>'aliases/'+hash(JSON.stringify([meta.category,meta.day,meta.language||'en',normalize(text)]))+'.json';
export const tokenCost=(stage,u={})=>stage==='image'?(((u.input_tokens_details?.text_tokens??u.input_tokens??0)*5)+(u.input_tokens_details?.image_tokens||0)*8+(u.output_tokens||0)*30)/1e6:((u.input_tokens||0)+(u.output_tokens||0)*5)/1e6;
export const imagePrompt=familyPrompt;
const responseJSON=data=>{if(data.status!=='completed')throw Error('incomplete_response');const text=(data.output||[]).filter(x=>x.type==='message').flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join('');return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g,''));};
export function illustrationStore(supabase){let prepared;const bucket=supabase.storage.from(BUCKET),delivery=new Map();return{
 prepare(){return prepared||=(async()=>{const {error}=await supabase.storage.createBucket(BUCKET,{public:false,allowedMimeTypes:['application/json','image/png'],fileSizeLimit:20000000});if(error&&!/already exists|duplicate/i.test(error.message))throw Error('Artwork storage unavailable');})();},
 async get(path){const {data,error}=await bucket.download(path,{cacheNonce:randomUUID()},{cache:'no-store'});if(!data){if(error&&!/not found|does not exist|404/i.test(error.message||''))throw Error('Artwork storage read failed');return null;}return JSON.parse(await data.text());},
 async put(path,value,{exclusive=false}={}){const {error}=await bucket.upload(path,Buffer.from(JSON.stringify(value)),{contentType:'application/json',upsert:!exclusive,cacheControl:'0'});if(!error)return true;if(exclusive&&/already exists|duplicate|resource.*exists/i.test(error.message||''))return false;throw Error('Artwork storage write failed');},
 async image(key,bytes){const {error}=await bucket.upload(`images/${key}.png`,bytes,{contentType:'image/png',upsert:false,cacheControl:'31536000'});if(error&&!/already exists|duplicate/i.test(error.message))throw Error('Artwork image write failed');},
 async bytes(key){const {data}=await bucket.download(`images/${key}.png`);return data?Buffer.from(await data.arrayBuffer()):null;},
 async paperBytes(key){const {data}=await bucket.download(`paper-v1/${key}.png`);return data?Buffer.from(await data.arrayBuffer()):null;},
 async savePaper(key,bytes){const {error}=await bucket.upload(`paper-v1/${key}.png`,bytes,{contentType:'image/png',upsert:false,cacheControl:'31536000'});if(error&&!/already exists|duplicate/i.test(error.message))throw Error('Artwork delivery preparation failed');},
 async deliveryURL(key){const cached=delivery.get(key);if(cached&&cached.expires>Date.now())return cached.url;
  const {data,error}=await bucket.createSignedUrl(`paper-v1/${key}.png`,21600);if(error||!data?.signedUrl)return null;
  if(delivery.size>=512)delivery.delete(delivery.keys().next().value);delivery.set(key,{url:data.signedUrl,expires:Date.now()+3600000});return data.signedUrl;},
 async list(prefix){const result=[];for(let offset=0;offset<2000;offset+=100){const {data,error}=await bucket.list(prefix,{limit:100,offset,sortBy:{column:'name',order:'asc'}});if(error)throw Error('Artwork queue read failed');result.push(...(data||[]).filter(x=>x.name.endsWith('.json')).map(x=>prefix+'/'+x.name));if(!data||data.length<100)break;}return result;}
};}
export function createDailyIllustrations({supabase,parseStories,store=illustrationStore(supabase),fetchImpl=fetch,trackUsage=async()=>{},now=Date.now,enabled=process.env.LOCAL_PREVIEW!=='1'&&process.env.WORLD_ILLUSTRATIONS_ENABLED!=='false',hasKey=()=>!!process.env.OPENAI_API_KEY,maxJobs=24,repairReviews=true,logger=console,trial=null}){
 const categories=[...new Set(['World News',...(trial?.categories||[])])];
 let draining,blocked=false,timer;const cache=new Map(),sourceIndexes=new Map();
 const paperImage=createPaperCache(id=>store.bytes(id),{readPrepared:store.paperBytes&&((id)=>store.paperBytes(id)),writePrepared:store.savePaper&&((id,bytes)=>store.savePaper(id,bytes))});
 const remember=(key,value)=>{if(cache.size>=256)cache.delete(cache.keys().next().value);cache.set(key,value);return value;};
 const asset=async key=>cache.get(key)||await store.get(`assets/${key}.json`).then(a=>[VERSION,'world-illustration-low-v1'].includes(a?.version)?remember(key,a):null);
 async function paid(stage,body,record,job){const at=now();const response=await fetchImpl('https://api.openai.com/v1/'+(stage==='image'?'images/edits':'responses'),{method:'POST',headers:{Authorization:'Bearer '+process.env.OPENAI_API_KEY,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(300000)});const data=await response.json();
  if(data.usage){const cost=tokenCost(stage,data.usage);const call={stage,usage:data.usage,costUSD:cost,elapsedMs:now()-at,requestId:response.headers.get('x-request-id')||data.id};record.calls.push(call);record.costUSD+=cost;await store.put(`claims/${job.key}.json`,record);await trackUsage({service:'openai',model:body.model,category:job.meta.category,time_slot:job.meta.timeSlot,language:'en',content_type:'world_illustration_'+stage,input_tokens:data.usage.input_tokens||0,output_tokens:data.usage.output_tokens||0,token_cost_usd:cost,search_cost_usd:0,estimated_cost_usd:cost,web_searches:0,provider_request_id:call.requestId,usage_metadata:{usage:data.usage,day:job.meta.day,artworkKey:job.key,quality:'low',size:'896x736',policy:VERSION,family:record.direction?.family},created_at:new Date(now()).toISOString()});}
  if(!response.ok){record.providerFailure={stage,code:/^[a-z0-9_]+$/i.test(data.error?.code||'')?data.error.code:'unspecified',type:/^[a-z0-9_]+$/i.test(data.error?.type||'')?data.error.type:'unspecified'};throw Error('provider_'+response.status);}return data;
 }
 async function reserve(day,key){for(let i=0;i<(trial?.day===day?trial.maxJobs:maxJobs);i++)if(await store.put(`budget/${day}/${String(i).padStart(3,'0')}.json`,{key,reservedUSD:.03,at:now()},{exclusive:true}))return true;return false;}
 async function queueReviewRepair(job,record){
  if(!repairReviews||job.parentKey||job.meta.day!==spendDay(now()))return;
  const key=hash(job.key+'bounded-review-repair-v1'),concerns=[...(record.plan?.visualConcerns||[]),...(record.plan?.qualityConcerns||[])];
  if(!concerns.length)return;
  const mapping={key,parentKey:job.key,concerns,at:now()};await store.put(`recoveries/${job.key}.json`,mapping,{exclusive:true});
  await store.put(`queue/${spendDay(now())}/${key}.json`,{...job,key,parentKey:job.key,reviewCorrections:concerns},{exclusive:true});
 }
 async function generate(job){if(trial&&job.meta.day!==trial.day)return;if(trial&&job.meta.timeSlot!==trial.slot)return;if(await asset(job.key))return;let reuseReservation=false;let record={key:job.key,meta:job.meta,policy:VERSION,status:'running',startedAt:now(),calls:[],costUSD:0};
  // Claims are global to the content hash, not a day. Uncertain/failed calls never auto-retry.
  if(!await store.put(`claims/${job.key}.json`,record,{exclusive:true})){
   const prior=await store.get(`claims/${job.key}.json`);
   if(prior?.status==='withheld'){await queueReviewRepair(job,prior);return;}
   const retryDirection=prior?.status==='failed'&&prior.error==='generation_failed'&&!prior.direction&&!prior.directionRetryUsed&&prior.calls?.length&&prior.calls.every(c=>c.stage==='direction')&&job.meta.day===spendDay(now())&&spendDay(prior.startedAt)===spendDay(now());
   const retryRejectedInput=prior?.status==='failed'&&prior.error==='provider_400'&&prior.direction&&!prior.imageRetryUsed&&prior.calls?.length&&prior.calls.every(c=>c.stage==='direction')&&job.meta.day===spendDay(now())&&spendDay(prior.startedAt)===spendDay(now());
   if(retryRejectedInput){if(!await store.put(`image-input-retries/${job.key}.json`,{at:now()},{exclusive:true}))return;record={...prior,status:'running',imageRetryUsed:true};reuseReservation=true;}
   else if(retryDirection){if(!await store.put(`direction-retries/${job.key}.json`,{at:now()},{exclusive:true}))return;record={...prior,status:'running',directionRetryUsed:true};reuseReservation=true;}
   else if(prior?.status!=='budget'||prior.calls?.length||spendDay(prior.startedAt)===spendDay(now())||!await store.put(`budget-retries/${job.key}-${spendDay(now())}.json`,{at:now()},{exclusive:true}))return;
   await store.put(`claims/${job.key}.json`,record);
  }
  try{
   if(!reuseReservation&&!await reserve(spendDay(now()),job.key)){record.status='budget';return;}
   let direction=record.imageRetryUsed?validateDirection(record.direction,job.shortText):null;
   if(!direction){record.stage='direction';
    const directed=await paid('direction',{model:'gpt-6.1-terra',store:false,max_output_tokens:1400,input:directionPrompt(job.shortText)+(job.reviewCorrections?.length?'\nAddress these previous review findings using ONLY the source facts: '+JSON.stringify(job.reviewCorrections):'')},record,job);
    direction=validateDirection(responseJSON(directed),job.shortText);
   }
   record.direction=direction;record.policy=VERSION;record.error=null;record.failureReason=null;record.providerFailure=null;await store.put(`claims/${job.key}.json`,record);
   const reference='data:image/png;base64,'+referenceFor(direction.family).toString('base64');
   record.stage='image';
   const image=await paid('image',{model:'gpt-image-2',images:[{image_url:reference}],prompt:imagePrompt(job.shortText,direction)+(job.reviewCorrections?.length?'\nCorrect the previous image issues without adding unsupported facts: '+JSON.stringify(job.reviewCorrections):''),n:1,size:'896x736',quality:'low',output_format:'png'},record,job);
   const encoded=image.data?.[0]?.b64_json;if(!encoded)throw Error('image_missing');
   await store.image(job.key,Buffer.from(encoded,'base64'));
   record.stage='vision';record.reviewPolicy=REVIEW_POLICY;
   const result=await paid('vision',{model:'gpt-6.1-terra',store:false,max_output_tokens:1800,text:{format:reviewFormat(job.shortText,direction)},input:[{role:'user',content:[{type:'input_text',text:reviewPrompt(job.shortText,direction)},{type:'input_image',image_url:'data:image/png;base64,'+encoded},{type:'input_image',image_url:reference}]}]},record,job);
   const plan=validateReview(responseJSON(result),job.shortText,direction);record.plan=plan;
   if(plan.visualConcerns.length||plan.qualityConcerns.length){record.status='withheld';await queueReviewRepair(job,record);return;}
   const regions=plan.regions.map(r=>({...r,at:Math.max(0,Math.min(.9,job.shortText.indexOf(r.trigger)/job.shortText.length))}));
   // First group is always visible. Subsequent reveals follow source phrase position.
   regions[0].at=0;
   try{await paperImage(job.key);}catch{logger.warn('Artwork delivery preparation deferred');}
   const value={version:VERSION,family:direction.family,referenceHash:referenceHash(direction.family),direction,key:job.key,summary:job.shortText,regions,createdAt:now(),costUSD:record.costUSD};await store.put(`assets/${job.key}.json`,value,{exclusive:true});remember(job.key,value);record.status='ready';
  }catch(e){record.status='failed';record.error=/^provider_\d+$/.test(e.message)?e.message:'generation_failed';record.failureStage=record.stage;record.failureReason=['incomplete_response','Invalid art direction','Too many illustration elements','Art direction lacks source support','Sensitive story needs restrained treatment','Invalid illustration review','Invalid illustration reveal','Incomplete illustration coverage','image_missing'].includes(e.message)?e.message:'provider_or_storage_failure';if(/provider_(401|402|403|429)/.test(record.error))blocked=true;logger.warn('World illustration: '+record.error);}
  finally{record.elapsedMs=now()-record.startedAt;await store.put(`claims/${job.key}.json`,record);}
 }
 async function carryDeferred(){
  if(!enabled||!hasKey())return;
  await store.prepare();const day=spendDay(now()),yesterday=spendDay(now()-864e5),since=spendDay(now()-7*864e5);
  for(const path of await store.list('queue/'+yesterday)){const job=await store.get(path);if(!job||!categories.includes(job.meta?.category)||job.meta?.language!=='en'||job.meta.day<since||job.key!==artworkKey(job.shortText))continue;const prior=await store.get(`claims/${job.key}.json`);if(prior?.status==='budget'&&!prior.calls?.length)await store.put(`queue/${day}/${job.key}.json`,job,{exclusive:true});}
 }
 async function drain(){if(!enabled||!hasKey()||blocked)return;if(draining)return draining;draining=(async()=>{await store.prepare();const paths=await store.list('queue/'+spendDay(now()));let index=0;const worker=async()=>{while(index<paths.length&&!blocked){const job=await store.get(paths[index++]);if(job)await withUsageContext({...job.meta,trialId:job.meta.trialId},()=>generate(job));}};await Promise.all([worker(),worker()]);})().catch(()=>logger.warn('World illustration worker paused')).finally(()=>{draining=null;});return draining;}
 async function queueRows(rows){if(!enabled||!hasKey())return;await store.prepare();for(const row of rows){if(row.language!=='en'||(trial&&(row.day!==trial.day||row.time_slot!==trial.slot)))continue;for(const source of prepareJobs(row,parseStories,{allowed:categories,fallbackToHeadline:true})){
   const baseKey=artworkKey(source.shortText),recovery=await store.get(`recoveries/${baseKey}.json`);
   const job={...source,meta:{...source.meta,trialId:currentUsageContext().trialId},key:recovery?.key||baseKey,...(recovery?{parentKey:baseKey,reviewCorrections:recovery.concerns}: {})};
   for(const a of [...job.aliases,{text:job.shortText}]){const path=aliasPath(job.meta,a.text),old=await store.get(path);const fallbackKey=old?.key!==job.key&&old?.key&&await asset(old.key)?old.key:old?.fallbackKey;await store.put(path,{key:job.key,text:normalize(a.text),...(fallbackKey?{fallbackKey}: {})});}
   if(!await asset(job.key))await store.put(`queue/${spendDay(now())}/${job.key}.json`,job,{exclusive:true});
  }}void drain();}
 async function queueEdition(category,day,timeSlot,language){if(!enabled||!hasKey()||!categories.includes(category)||language!=='en')return;const {data,error}=await supabase.from('news_summaries').select(columns).eq('category',category).eq('day',day).eq('time_slot',timeSlot).eq('language',language).is('user_id',null).is('shared_key',null);if(error)throw Error('Artwork edition unavailable');await queueRows(data||[]);}
 async function reconcileLatest(){if(!enabled||!hasKey())return;const {data,error}=await supabase.from('news_summaries').select(columns).in('category',categories).eq('language','en').in('time_slot',['Morning','Evening','Daily']).gte('day',new Date(now()-7*864e5).toISOString().slice(0,10)).lte('day',spendDay(now())).is('user_id',null).is('shared_key',null).order('day',{ascending:false}).limit(384);if(error)throw Error('Artwork catch-up unavailable');const rows=(data||[]).filter(verified);const day=rows[0]?.day;await queueRows(rows.filter(r=>r.day===day));}
 // A daily recap can combine two reports into one attributed paragraph. Its
 // published lead headline identifies the same approved artwork as the full card;
 // arbitrary client text and unverified attribution maps cannot create aliases.
 async function recapAlias(meta,text){
  if(!supabase)return null;
  const scope=JSON.stringify([meta.category,meta.day,meta.language]);let item=sourceIndexes.get(scope);
  if(!item||item.expires<now()){
   const promise=(async()=>{
    const {data,error}=await supabase.from('news_summaries').select(columns).eq('category',meta.category).eq('day',meta.day).eq('language',meta.language).in('time_slot',['Morning','Evening','Daily']).is('user_id',null).is('shared_key',null);
    if(error)throw Error('Recap artwork sources unavailable');const index=new Map();
    const title=t=>String(t||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
    for(const row of data||[]){if(!verified(row))continue;let parts=row.briefing_sources;if(typeof parts==='string')try{parts=JSON.parse(parts);}catch{parts=null;}
     if(!Array.isArray(parts)||!parts.length||!parts.every(p=>typeof p?.text==='string')||normalize(parts.map(p=>p.text).join(' '))!==normalize(row.briefing))continue;
     const jobs=prepareJobs(row,parseStories,{allowed:categories,fallbackToHeadline:true});
     for(const part of parts){const lead=part.stories?.[0]?.headline;if(!lead)continue;const job=jobs.find(j=>title(j.headline)===title(lead));if(job)index.set(normalize(part.text),{text:normalize(part.text),key:artworkKey(job.shortText)});}
    }return index;
   })();
   item={promise,expires:now()+60000};if(sourceIndexes.size>=32)sourceIndexes.delete(sourceIndexes.keys().next().value);sourceIndexes.set(scope,item);
   promise.catch(()=>{if(sourceIndexes.get(scope)===item)sourceIndexes.delete(scope);});
  }
  return (await item.promise).get(normalize(text))||null;
 }
 async function lookup(meta,text){
  if(!enabled||!categories.includes(meta.category)||meta.language!=='en')return null;
  let row=await store.get(aliasPath(meta,text));if(!row||row.text!==normalize(text))row=await recapAlias(meta,text);if(!row)return null;
  const recovery=await store.get(`recoveries/${row.key}.json`),current=await asset(recovery?.key||row.key);
  const value=current||(row.fallbackKey?await asset(row.fallbackKey):null);
  if(value){let imageUrl;try{imageUrl=await store.deliveryURL?.(value.key);}catch{}
   return{text:normalize(text),status:'ready',artifact:{type:'illustration',policy:value.version,family:value.family||null,id:value.key,from:0,to:1,regions:value.regions,script:value.summary,...(imageUrl?{imageUrl}:{})}};
  }
  const pending=await store.get(`claims/${recovery?.key||row.key}.json`);
  return{text:normalize(text),status:pending?.status==='running'?'pending':pending?.status||'pending',artifact:null};
 }
 async function regenerateWithheld(keys=regeneration.keys){
  if(!enabled||!hasKey())return {queued:0};
  await store.prepare();let queued=0;
  const paths=await store.list('queue/'+spendDay(now()));
  for(const path of paths){const source=await store.get(path);if(!source||!keys.includes(source.key)||source.meta?.day!==regeneration.day)continue;
   const prior=await store.get(`claims/${source.key}.json`);
   if(prior?.status!=='withheld'||await asset(source.key))continue;
   const key=hash(source.key+'owner-approved-regeneration-2026-11-02');
   const mapping={key,parentKey:source.key,concerns:prior.plan?.visualConcerns||[],at:now()};
   await store.put(`recoveries/${source.key}.json`,mapping,{exclusive:true});
   const job={...source,key,parentKey:source.key,reviewCorrections:mapping.concerns};
   for(const alias of [...job.aliases,{text:job.shortText}])await store.put(aliasPath(job.meta,alias.text),{key,text:normalize(alias.text)});
   if(await store.put(`queue/${spendDay(now())}/${key}.json`,job,{exclusive:true}))queued++;
  }
  await drain();await drain();return {queued};
 }
 async function editionStatus(day,slot='Morning'){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!['Morning','Evening'].includes(slot))throw Error('Invalid edition');
  const {data,error}=await supabase.from('news_summaries').select(columns).in('category',categories).eq('day',day).eq('time_slot',slot).eq('language','en').is('user_id',null).is('shared_key',null);if(error)throw Error('Artwork edition unavailable');
  const stories=[];for(const row of data||[]){const jobs=prepareJobs(row,parseStories,{allowed:categories,fallbackToHeadline:true});for(const [index,story]of parseStories(row).entries()){
   const job=jobs.find(j=>j.headline===story.headline);if(!job){stories.push({category:row.category,index:index+1,headline:story.headline,status:'not_queued'});continue;}
   const key=artworkKey(job.shortText),recovery=await store.get(`recoveries/${key}.json`),parent=await store.get(`claims/${key}.json`),claim=recovery?await store.get(`claims/${recovery.key}.json`):parent,ready=await asset(recovery?.key||key);
   stories.push({category:row.category,index:index+1,headline:story.headline,status:ready?'ready':claim?.status||'pending',stage:claim?.failureStage||claim?.stage||claim?.calls?.at(-1)?.stage,error:claim?.error||null,reason:claim?.failureReason||null,providerCode:claim?.providerFailure?.code||null,review:[...(claim?.plan?.visualConcerns||[]),...(claim?.plan?.qualityConcerns||[])],repair:!!recovery,startedAt:parent?.startedAt||null,finishedAt:ready?.createdAt||null,elapsedMs:(parent?.elapsedMs||0)+(recovery?claim?.elapsedMs||0:0),costUSD:(parent?.costUSD||0)+(recovery?claim?.costUSD||0:0)});
  }}return{day,slot,expected:stories.length,ready:stories.filter(s=>s.status==='ready').length,stories};
 }
 async function status(){await store.prepare();const slots=await store.list('budget/'+spendDay(now()));const entries=await Promise.all(slots.map(async path=>{const slot=await store.get(path);return slot?store.get(`claims/${slot.key}.json`):null;}));return{enabled:enabled&&hasKey(),categories,category:'World News',policy:VERSION,reviewPolicy:REVIEW_POLICY,families:FAMILIES,quality:'low',size:'896x736',maxDailyJobs:trial?.day===spendDay(now())?trial.maxJobs:maxJobs,reviewFindings:entries.filter(r=>r?.status==='withheld').map(r=>({id:r.key,day:r.meta.day,policy:r.policy||'world-illustration-low-v1',family:r.direction?.family,qualityConcerns:r.plan?.qualityConcerns||[],concerns:(r.plan?.visualConcerns||[]).map(x=>String(x).slice(0,400))})),reservedUSD:slots.length*.03,estimatedActualUSD:entries.reduce((n,r)=>n+(r?.costUSD||0),0),currentPolicyCounts:entries.filter(r=>r?.policy===VERSION).reduce((out,r)=>({...out,[r.status]:(out[r.status]||0)+1}),{}),counts:entries.filter(Boolean).reduce((out,r)=>({...out,[r.status]:(out[r.status]||0)+1}),{}),blocked};}
 return{queueRows,queueEdition,editionStatus,reconcileLatest,regenerateWithheld,carryDeferred,drain,lookup,status,start(){if(!enabled)return;let lastDay=spendDay(now());void carryDeferred().then(()=>drain()).catch(()=>logger.warn('World artwork carryover paused'));timer=setInterval(()=>{const day=spendDay(now());if(day!==lastDay){lastDay=day;void carryDeferred().then(()=>reconcileLatest()).catch(()=>logger.warn('World artwork catch-up paused'));}void drain();},60000);timer.unref?.();return()=>clearInterval(timer);},register(app){
  app.get('/api/world-illustrations/status',async(req,res)=>{try{res.set('Cache-Control','no-store').json(req.query?.day?await editionStatus(req.query.day,req.query.slot||'Morning'):await status());}catch{res.status(503).json({error:'Artwork status unavailable'});}});
  app.get('/api/world-illustrations/image/:id',async(req,res)=>{if(!/^[a-f0-9]{64}$/.test(req.params.id))return res.sendStatus(400);try{if(!await asset(req.params.id))return res.sendStatus(404);const paper=req.query?.paper==='transparent-v1';const image=paper?await paperImage(req.params.id):null;const bytes=paper?image?.bytes:await store.bytes(req.params.id);if(!bytes)return res.sendStatus(404);if(paper)res.set('X-Illustration-Paper',image.processed?'transparent-v1':'original');res.type('png').set({'Cache-Control':'public,max-age=31536000,immutable','X-Content-Type-Options':'nosniff'}).send(bytes);}catch{res.sendStatus(503);}});
 }};
}
