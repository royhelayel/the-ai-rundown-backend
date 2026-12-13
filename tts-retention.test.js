import test from 'node:test';
import assert from 'node:assert/strict';
import {audioRetentionPlan} from './tts-retention.js';
const now=Date.parse('2026-12-13T12:00:00Z'),key=t=>t==='weekly'?'a'.repeat(32)+'.mp3':t==='daily'?'b'.repeat(32)+'.mp3':'c'.repeat(32)+'.mp3';
const file=(name,date='2026-10-01')=>({name,created_at:date,metadata:{size:100}});
const client=rows=>({from:()=>({select:()=>({range:async()=>({data:rows})})})});
test('retains old period audio and recent daily references, deletes only old unreferenced mp3s',async()=>{
 const plan=await audioRetentionPlan({supabase:client([{day:'2026-09-30',time_slot:'Monthly',briefing:'weekly'},{day:'2026-12-12',time_slot:'Morning',content:'daily'}]),files:[file(key('weekly')),file(key('daily')),file('d'.repeat(32)+'.mp3'),file('e'.repeat(32)+'.mp3','2026-12-12'),file('unknown.mp3')],cacheFile:key,storyScripts:()=>[],recapScript:t=>t,now});
 assert.deepEqual(plan.stale.map(f=>f.name),['d'.repeat(32)+'.mp3']);assert.equal(plan.protectedFiles,2);
});
test('failed reference reads fail closed',async()=>{
 await assert.rejects(audioRetentionPlan({supabase:{from:()=>({select:()=>({range:async()=>({error:{message:'restricted'}})})})},files:[],cacheFile:key,storyScripts:()=>[],recapScript:t=>t,now}),/aborted/);
});
test('reads every reference page before permitting deletion',async()=>{
 let calls=0;const db={from:()=>({select:()=>({range:async()=>++calls===1?{data:Array.from({length:500},()=>({day:'2026-01-01',time_slot:'Morning'}))}:{error:{message:'unavailable'}}})})};
 await assert.rejects(audioRetentionPlan({supabase:db,files:[],cacheFile:key,storyScripts:()=>[],recapScript:t=>t,now}),/aborted/);assert.equal(calls,2);
});
