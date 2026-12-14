import test from 'node:test';import assert from 'node:assert/strict';
import {FAMILIES,REVIEW_POLICY,REVIEW_CATEGORIES,isSensitiveStory,referenceFor,styleKey,directionPrompt,validateDirection,familyPrompt,reviewPrompt,reviewFormat,validateReview} from './art-direction.js';
const summary='A newspaper announced closure next month, citing eviction and blocked donations.';
const direction={family:'editorial-cartoon',tone:'neutral',concept:'A newspaper under pressure',elements:[{description:'One folded newspaper',sourceQuote:'newspaper'}],labels:[{text:'Closure planned',sourceQuote:'closure next month'}]};
test('all approved families have real reference images and source-scoped prompts',()=>{for(const family of FAMILIES){assert.ok(referenceFor(family).length>1000);const prompt=familyPrompt(summary,{...direction,family});assert.ok(prompt.includes(summary));assert.match(prompt,/STYLE reference/);assert.match(prompt,/One coherent scene/);}assert.match(directionPrompt(summary),/number alone is insufficient/);assert.equal(styleKey(summary),styleKey(' '+summary+' '));});
test('rejects unsupported labels, excessive clutter, invalid treatment and playful sensitive scenes',()=>{assert.equal(validateDirection(direction,summary),direction);assert.throws(()=>validateDirection({...direction,family:'random'},summary));assert.throws(()=>validateDirection({...direction,elements:Array(4).fill(direction.elements[0])},summary));assert.throws(()=>validateDirection({...direction,labels:[{text:'Closed',sourceQuote:'not supplied'}]},summary));assert.throws(()=>validateDirection({...direction,family:'character-led'},summary+' A person was killed.'));assert.throws(()=>validateDirection(direction,summary+' An execution caused pain.'));});
test('coherent illustrations can remain whole; reveal cuts must cover image and have source triggers',()=>{const plan={regions:[{top:0,bottom:1,trigger:'newspaper',label:'Whole scene'}],visualConcerns:[],qualityConcerns:[]};assert.equal(validateReview(plan,summary),plan);assert.throws(()=>validateReview({...plan,regions:[{top:0,bottom:.4,trigger:'newspaper'}]},summary));assert.throws(()=>validateReview({...plan,qualityConcerns:undefined},summary));});
const review=(findings=[],context={})=>({family:'editorial-cartoon',tone:'neutral',regions:[{top:0,bottom:1,trigger:'newspaper',label:'Whole scene'}],findings,...context});
test('obituary wording requires serious treatment even when the short source says dies or died',()=>{
 for(const wording of ['Paul Martin dies aged 88.','Paul Martin died aged 88.']){
  const source=summary+' '+wording;assert.equal(isSensitiveStory(source),true);
  assert.throws(()=>validateDirection(direction,source),/restrained treatment/);
  assert.equal(validateDirection({...direction,tone:'serious'},source).tone,'serious');
  const prompt=reviewPrompt(source,direction);assert.match(prompt,/Required tone: serious/);assert.match(prompt,/static memorial are appropriate/);
  assert.deepEqual(reviewFormat(source,direction).schema.properties.tone.enum,['serious']);
 }
 assert.equal(isSensitiveStory('Nithya Raman sworn in as mayor.'),false);
});
test('review context stays within its chosen family rather than applying anime criteria everywhere',()=>{
 for(const family of FAMILIES){const d={...direction,family},format=reviewFormat(summary,d);
  assert.equal(format.strict,true);assert.equal(format.type,'json_schema');assert.deepEqual(format.schema.properties.family.enum,[family]);
  assert.equal(validateReview(review([],{family}),summary,d).reviewPolicy,REVIEW_POLICY);
  assert.throws(()=>validateReview(review([],{family:FAMILIES.find(f=>f!==family)}),summary,d),/Invalid illustration review/);
 }
 assert.throws(()=>validateReview(review([],{tone:'light'}),summary,direction));
});
test('minor preferences are advisory and cannot hide an otherwise acceptable image',()=>{
 const result=validateReview(review([{category:'style_preference',reason:'A different object pose might be more lively.'}]),summary,direction);
 assert.deepEqual(result.visualConcerns,[]);assert.deepEqual(result.qualityConcerns,[]);assert.equal(result.advisoryNotes.length,1);
});
test('every material failure still blocks even when minor preferences are also present',()=>{
 for(const category of REVIEW_CATEGORIES.filter(c=>c!=='style_preference')){
  const result=validateReview(review([{category,reason:'Material observed issue.'},{category:'style_preference',reason:'Minor pose preference.'}]),summary,direction);
  assert.equal(result.visualConcerns.length+result.qualityConcerns.length,1);assert.equal(result.advisoryNotes.length,1);
 }
});
test('unclassified, malformed or legacy-format new reviews fail closed',()=>{
 assert.throws(()=>validateReview(review([{category:'whatever',reason:'Unknown category'}]),summary,direction));
 assert.throws(()=>validateReview(review([{category:'accuracy',reason:''}]),summary,direction));
 assert.throws(()=>validateReview(review([{category:'accuracy',reason:{}}]),summary,direction));
 assert.throws(()=>validateReview({...review([{category:'style_preference',reason:'Minor pose preference.'}]),visualConcerns:['Invented number']},summary,direction));
 assert.throws(()=>validateReview({...review(),findings:undefined,visualConcerns:[],qualityConcerns:[]},summary,direction));
 assert.throws(()=>validateReview({...review(),regions:[{top:0,bottom:.5,trigger:'newspaper'}]},summary,direction));
});
