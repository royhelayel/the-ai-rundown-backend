import {createHash} from 'node:crypto';
// Cache only successful stage results, tied to exact evidence, policy and edition.
export function createEveningCheckpoints({supabase,revision='evening-reuse-v1',onStorageFailure=()=>{}}){
 const bucket=supabase.storage.from('news-generation-checkpoints');let prepared;const active=new Map();const fail=message=>{onStorageFailure();throw Error(message);};
 const prepare=()=>prepared||=(async()=>{const {error}=await supabase.storage.createBucket('news-generation-checkpoints',{public:false,allowedMimeTypes:['application/json'],fileSizeLimit:2000000});if(error&&!/already exists|duplicate/i.test(error.message||''))fail('Evening checkpoints unavailable');})();
 return async function checkpoint(meta,stage,input,work){
  if(meta.timeSlot!=='Evening')return work();
  await prepare();
  const key=`${meta.day}/${createHash('sha256').update(JSON.stringify([revision,meta,stage,input])).digest('hex')}.json`;
  if(active.has(key))return active.get(key);
  const task=(async()=>{
  const {data,error}=await bucket.download(key);
  if(error&&!/not found|does not exist/i.test(error.message||'')&&String(error.statusCode)!=='404')fail('Evening checkpoint read failed');
  if(data){const saved=JSON.parse(await data.text());if(saved.revision!==revision||saved.stage!==stage)fail('Invalid evening checkpoint');return saved.result;}
  const result=await work();
  const {error:writeError}=await bucket.upload(key,Buffer.from(JSON.stringify({revision,stage,result})),{contentType:'application/json',upsert:true,cacheControl:'0'});
  if(writeError)fail('Evening checkpoint save failed');
  return result;
  })();
  active.set(key,task);try{return await task;}finally{active.delete(key);}
 };
}
