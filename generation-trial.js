export const TRIAL_DAY='2026-12-14';
export async function readTrial(db){const {data,error}=await db.from('app_settings').select('value').eq('key','generation_trial').maybeSingle();if(error)throw Error('Trial authorization unavailable');return data?.value||null;}
export function permitsTrial(trial,scope,now=Date.now()){
 return !!(trial?.status==='running'&&trial.id&&trial.id===scope.trialId&&trial.day===scope.day&&trial.slot===scope.timeSlot&&trial.language===scope.language&&scope.language==='en'&&Date.parse(trial.expiresAt)>now&&(!scope.category||trial.categories?.includes(scope.category)));
}
export async function claimTrial(db,id,{day,slot,language},now=Date.now()){
 const trial=await readTrial(db);
 if(!id||!trial||trial.id!==id||trial.status!=='armed'||trial.day!==day||trial.slot!==slot||trial.language!==language||language!=='en'||Date.parse(trial.expiresAt)<=now)throw Error('No matching authorized one-cycle trial');
 const value={...trial,status:'running',startedAt:new Date(now).toISOString()};
 const {data,error}=await db.from('app_settings').update({value,updated_at:new Date(now).toISOString()}).eq('key','generation_trial').eq('value->>id',id).eq('value->>status','armed').select('value').single();
 if(error||!data)throw Error('Trial already claimed or unavailable');return value;
}
