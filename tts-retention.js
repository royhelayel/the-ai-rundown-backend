// Protect referenced audio before removing old cache objects. Failed reads abort cleanup.
export async function audioRetentionPlan({supabase,files,cacheFile,storyScripts,recapScript,now=Date.now()}) {
 const cutoff=new Date(now-14*86400000).toISOString().slice(0,10), keep=new Set();
 const protect=text=>{if(typeof text!=='string'||!text.trim())return;keep.add(cacheFile(text));keep.add(cacheFile(recapScript(text)));};
 const visit=value=>{if(typeof value==='string')protect(value);else if(Array.isArray(value))value.forEach(visit);else if(value&&typeof value==='object')Object.values(value).forEach(visit);};
 for(let offset=0;;offset+=500){
  const {data,error}=await supabase.from('news_summaries').select('day,time_slot,content,stories_content,briefing,briefing_sources').range(offset,offset+499);
  if(error||!Array.isArray(data))throw Error('Retention aborted: could not read all brief references');
  for(const row of data){
   if(!['Weekly','Monthly'].includes(row.time_slot)&&row.day<cutoff)continue;
   for(const raw of [row.content,row.stories_content]){protect(raw);for(const script of storyScripts(raw))protect(script);}
   protect(row.briefing);visit(row.briefing_sources);
   // Shorter brief cards narrate individual recap sentences/paragraphs.
   for(const part of String(row.briefing||'').split(/\n+|(?<=[.!?])\s+/))protect(part);
  }
  if(data.length<500)break;
 }
 const stale=files.filter(f=>/^([a-f0-9]{32})\.mp3$/i.test(f.name)&&!keep.has(f.name)&&Number.isFinite(Date.parse(f.created_at))&&Date.parse(f.created_at)<now-14*86400000);
 return {stale,protectedFiles:files.filter(f=>keep.has(f.name)).length,totalBytes:stale.reduce((s,f)=>s+Number(f.metadata?.size||0),0)};
}
