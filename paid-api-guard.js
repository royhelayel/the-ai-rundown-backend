// One outbound barrier for production, pilots, retries and on-demand synthesis.
const PROVIDERS=new Set(['api.anthropic.com','api.openai.com','api.voyageai.com','google.serper.dev','api.v7.unrealspeech.com','api.elevenlabs.io','api.revid.ai','api.resend.com']);
const credentials=headers=>{const h=new Headers(headers);return ['authorization','x-api-key','api-key','x-api-token'].some(k=>h.has(k));};
export function createPaidAPIGuard({fetchImpl,control,healthy,storageHost,pollMs=3000,timeoutMs=10000}) {
 let blocked=null;const active=new Set();
 const stop=(reason='generation_paused')=>{blocked=reason;for(const c of active)c.abort(new Error('Paid API blocked: '+reason));};
 const bounded=async(fn)=>{let timer;try{return await Promise.race([fn(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Supabase safety check timed out')),timeoutMs);})]);}finally{clearTimeout(timer);}};
 async function allowed(){if(blocked)throw Error('Paid API blocked: '+blocked);const enabled=await bounded(control);if(enabled!==true){stop('generation_paused_or_unavailable');throw Error('Paid API blocked: generation paused or unavailable');}}
 async function guardedFetch(input,init={}) {
  const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
  const headers=init.headers??input?.headers;
  if(url.hostname===storageHost)return fetchImpl(input,init);
  const provider=PROVIDERS.has(url.hostname),auth=credentials(headers)||[...url.searchParams.keys()].some(k=>/^(api[_-]?key|access_token|token)$/i.test(k));
  const method=String(init.method??input?.method??'GET').toUpperCase();
  const unregisteredWrite=!['GET','HEAD'].includes(method)&&url.hostname!=='news.google.com';
  if(!provider&&!auth&&!unregisteredWrite)return fetchImpl(input,init);
  if(!provider)throw Error('Unregistered authenticated outbound provider blocked');
  await allowed();
  try{await bounded(healthy);await allowed();}catch(error){stop('supabase_unavailable');throw error;}
  const controller=new AbortController();active.add(controller);
  const timer=setInterval(()=>allowed().catch(()=>stop('generation_paused_or_unavailable')),pollMs);timer.unref?.();
  try{
   const response=await fetchImpl(input,{...init,redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(300000),...(init.signal?[init.signal]:[])])});
   if(!response.ok){
    let refusal=false;
    if(url.hostname==='api.openai.com'&&response.status===400){try{refusal=(await response.clone().json()).error?.code==='moderation_blocked';}catch{}}
    if(!refusal)stop('provider_error'); // An explicit, non-billed safety refusal withholds only that story.
   }
   // Streaming work remains guarded until its body has finished, not just until headers.
   if(response.body){let finished=false;const finish=()=>{if(!finished){finished=true;clearInterval(timer);active.delete(controller);}};const reader=response.body.getReader();return new Response(new ReadableStream({async pull(c){try{const part=await reader.read();if(part.done){finish();c.close();}else c.enqueue(part.value);}catch(e){finish();c.error(e);}},async cancel(reason){finish();await reader.cancel(reason);}}),{status:response.status,statusText:response.statusText,headers:response.headers});}
   clearInterval(timer);active.delete(controller);return response;
  }catch(error){clearInterval(timer);active.delete(controller);stop('provider_request_failed');throw error;}
 }
 return {fetch:guardedFetch,stop,reset:()=>{blocked=null;},status:()=>({blocked,active:active.size})};
}
