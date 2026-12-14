import fs from 'node:fs';
import {hash,normalize} from '../daily-motion/source.js';
export const POLICY='world-three-families-v2';
export const REVIEW_POLICY='family-tone-review-v1';
export const isSensitiveStory=summary=>/\b(execution|executions|killed|dead|death|dies|died|dying|obituary|funeral|mourning|bereaved|bereavement|lethal|pain|rape|abuse|murder|wounded|injured|victims|hostage|suicide)\b/i.test(summary);
export const FAMILIES=['editorial-cartoon','character-led','data-process'];
const references=Object.fromEntries(FAMILIES.map(family=>[family,fs.readFileSync(new URL(`./references/${family}.png`,import.meta.url))]));
export const referenceFor=family=>{if(!FAMILIES.includes(family))throw Error('Invalid art family');return references[family];};
export const referenceHash=family=>hash(referenceFor(family));
export const styleKey=text=>hash(JSON.stringify([POLICY,'gpt-image-2','low','896x736',FAMILIES.map(referenceHash),normalize(text)]));
export function directionPrompt(summary){return `Choose an editorial treatment for this checked short news summary: ${JSON.stringify(summary)}. Use only its facts. Return JSON only: {"family":"editorial-cartoon|character-led|data-process","tone":"neutral|serious|light","concept":"one central visual idea, under 180 characters","elements":[{"description":"one simple object or fictional character","sourceQuote":"exact nonempty phrase from summary"}],"labels":[{"text":"short caption, at most 32 characters","sourceQuote":"exact nonempty phrase from summary"}]}. Maximum 3 elements, 3 labels. Choose editorial-cartoon for institutional pressure, disputes, restrictions or decisions: one metaphorical central object and at most two support symbols. Choose character-led for everyday experiences, work, education or consumer consequences: one generic fictional adult and at most one support object. Choose data-process ONLY when a supported comparison, quantity relationship or mechanism usefully explains the story; a number alone is insufficient. Depict only relationships stated in summary. For deaths, violence, executions, suffering or sensitive allegations, use serious tone and neutral symbolic objects, never cheerful characters, anthropomorphic victims or humor. Do not invent outcomes, motives, numbers, routes, settings, identities, or before/after comparisons. Preserve uncertainty, attribution and future timing. Quotes must be verbatim from source. Design for a 350x295 px phone area, not a full page. No panels, paragraphs, charts for isolated numbers, or unrelated decoration.`;}
export function validateDirection(value,summary){
 if(!FAMILIES.includes(value?.family)||!['neutral','serious','light'].includes(value.tone)||typeof value.concept!=='string'||!value.concept||value.concept.length>200)throw Error('Invalid art direction');
 for(const field of ['elements','labels']){if(!Array.isArray(value[field])||value[field].length>3||(field==='elements'&&!value[field].length))throw Error('Too many illustration elements');for(const item of value[field]){const text=field==='labels'?item.text:item.description;if(typeof text!=='string'||!text.trim()||text.length>(field==='labels'?32:220)||typeof item.sourceQuote!=='string'||!item.sourceQuote||!summary.includes(item.sourceQuote))throw Error('Art direction lacks source support');}}
 const sensitive=isSensitiveStory(summary);
 if(sensitive&&(value.family==='character-led'||value.tone!=='serious'))throw Error('Sensitive story needs restrained treatment');
 return value;
}
export function familyPrompt(summary,direction){const style={
 'editorial-cartoon':'Sophisticated editorial cartoon: confident lively ink contours, flat charcoal fills and restrained subtle texture. One central object with subtle expression only when tone permits. At most two smaller supporting symbols. No giant hands, distressed caricatures, backgrounds, scattered papers or scenery.',
 'character-led':'Sophisticated friendly character-led 2D editorial illustration. One generic fictional adult, smooth expressive contours and restrained warm shading, at most one support object. Never a recognizable real individual or copyrighted character. No surrounding office furniture, plants or invented literal event reconstruction.',
 'data-process':'Clean flat 2D data/process illustration with large objects and purposeful visual flow. Crisp geometry, no decorative character. Quantities preserve all qualifiers; approximately half must never become an exact half. No pie chart unless all quantities and proportions are supplied and accurate. A lock on funds means frozen, not recovered. Arrows must preserve direction, chronology and attribution.'
 }[direction.family];return `Create a NEW RadioNews illustration using the attached image ONLY as a visual STYLE reference. Do NOT copy its subject, text, people, statistics or composition mechanically. Sole factual source: ${JSON.stringify(summary)}. Art direction: ${JSON.stringify(direction)}. ${style} Match the approved reference's polish, line quality, simplicity, visual hierarchy, warm ivory #fbf8eb, charcoal and muted ochre. Canvas 896x736 for a 350x295 phone illustration area. Main subject large, maximum three meaningful elements, no clutter or excessive empty borders. Use ONLY these labels verbatim if needed: ${JSON.stringify(direction.labels.map(x=>x.text))}. No additional prose, numbers or small print. Serious tone means no humor, smiling victims or anthropomorphic suffering. Do not add facts, settings, dates, identities or implied outcomes. Planned events remain planned; allegations remain attributed. One coherent scene, not horizontal infographic bands. No app UI, no watermark, no photorealism, no 3D.`;}
const REVIEW_FAMILIES={
 'editorial-cartoon':'An object-led metaphor is valid. No person, face, expression, anthropomorphism, action pose or anime treatment is required. Static chairs, documents, candles and respectful memorial symbols are valid when relevant to the source. Controlled hatching and restrained shading are allowed. Assess the editorial-cartoon reference, never the character-led reference.',
 'character-led':'A simplified generic fictional adult is the central subject. Neutral, thoughtful and restrained expressions are valid. Anime inspiration is not a requirement for identical facial proportions, a fixed pose, exaggerated emotion or cheerfulness. Gender, age and appearance may vary; assess clarity and appropriate treatment rather than resemblance to the reference character.',
 'data-process':'A clear comparison or mechanism with accurate quantities, proportions, units, direction and chronology is central. Flat geometric icons, boxes, labels and purposeful arrows belong to this family. No character, expressive face, organic cartoon drawing or anime treatment is required.'
};
const reviewTone=(summary,direction)=>isSensitiveStory(summary)?'serious':direction.tone;
export const REVIEW_CATEGORIES=['accuracy','attribution','readability','composition','tone','family_mismatch','style_preference'];
export function reviewFormat(summary,direction){return{type:'json_schema',name:'illustration_review',strict:true,schema:{
 type:'object',additionalProperties:false,required:['family','tone','regions','findings'],properties:{
  family:{type:'string',enum:[direction.family]},tone:{type:'string',enum:[reviewTone(summary,direction)]},
  regions:{type:'array',items:{type:'object',additionalProperties:false,required:['top','bottom','trigger','label'],properties:{top:{type:'number'},bottom:{type:'number'},trigger:{type:'string'},label:{type:'string'}}}},
  findings:{type:'array',items:{type:'object',additionalProperties:false,required:['category','reason'],properties:{category:{type:'string',enum:REVIEW_CATEGORIES},reason:{type:'string'}}}}
 }
}};}
export function reviewPrompt(summary,direction){
 const tone=reviewTone(summary,direction);
 return `Review policy ${REVIEW_POLICY}. Inspect the FIRST image against the sole source ${JSON.stringify(summary)} and the approved direction ${JSON.stringify(direction)}. Required family: ${direction.family}. Required tone: ${tone}. SECOND image is STYLE REFERENCE ONLY for this family; its subject, facts, composition and emotional tone are unrelated. Never transfer requirements from another family or require copying a reference pose or object.
FAMILY CRITERIA: ${REVIEW_FAMILIES[direction.family]}
TONE CRITERIA: ${tone==='serious'?'Use dignified, restrained treatment. Neutral symbolic objects and a static memorial are appropriate. Do not demand playfulness, smiles, expressive faces, anthropomorphism or humor. Block trivialization of death or suffering, cheerful victims, or graphic/inappropriate treatment.':tone==='neutral'?'Calm, static, institutional or informative treatment is appropriate. Playful expressions and personified objects are optional, never required.':'A light treatment is permitted, but humor and exaggerated expressions are optional. Do not trivialize sensitive facts.'}
BLOCKING FINDINGS ONLY:
accuracy: a materially false or invented fact, event, quantity, relationship or outcome.
attribution: a material missing source, uncertainty, approximation or future qualifier that makes the visual misleading.
readability: essential labels or the main subject cannot be understood at 350x295 phone size.
composition: a major overlap, clipping, distortion or clutter that materially obscures the explanation; an irrelevant element that changes its meaning.
tone: treatment inappropriate to the required story tone.
family_mismatch: clearly outside the selected family, such as photorealism/3D instead of the requested 2D illustration, or no character in a genuinely character-led direction. A static object, restrained shading, formal labels or absence of anime features in an editorial cartoon are NOT family mismatches.
ADVISORY ONLY (style_preference): nonessential preferences for pose, expression, liveliness, texture, line looseness, label shape or closer reference resemblance when the image remains clear, polished and appropriate. Do not relabel a minor preference as a blocker. Accuracy alone is insufficient: major visual defects must still block.
Recognize clearly symbolic editorial objects as metaphors rather than documentary scenes. Do not infer hidden facts from ordinary generic props. Review tone and family independently of minor aesthetic preferences.
Return JSON only: {"family":"${direction.family}","tone":"${tone}","regions":[{"top":0,"bottom":1,"trigger":"exact phrase from source","label":"whole scene"}],"findings":[{"category":"accuracy|attribution|readability|composition|tone|family_mismatch|style_preference","reason":"specific observed issue and its effect"}]}. Use an empty findings array when appropriate. Do not invent findings. Prefer ONE full-image region for a coherent scene. Only use 2–4 full-width bands separated by empty gutters; never cut through an object or label for reveals. Regions must partition 0..1 without gaps/overlap, with exact source triggers.`;
}
export function validateReview(plan,summary,direction){
 if(direction&&!Array.isArray(plan?.findings))throw Error('Invalid illustration review');
 if(Array.isArray(plan?.findings)){
  if(!direction||plan.family!==direction.family||plan.tone!==reviewTone(summary,direction)||plan.findings.length>12||Object.keys(plan).some(k=>!['family','tone','regions','findings'].includes(k)))throw Error('Invalid illustration review');
  const buckets={accuracy:'visualConcerns',attribution:'visualConcerns',readability:'qualityConcerns',composition:'qualityConcerns',tone:'qualityConcerns',family_mismatch:'qualityConcerns',style_preference:'advisoryNotes'};
  const normalized={...plan,reviewPolicy:REVIEW_POLICY,visualConcerns:[],qualityConcerns:[],advisoryNotes:[]};
  for(const finding of plan.findings){if(!Object.hasOwn(buckets,finding?.category)||typeof finding.reason!=='string'||!finding.reason.trim()||finding.reason.length>800)throw Error('Invalid illustration review');normalized[buckets[finding.category]].push(finding.reason);}
  plan=normalized;
 }
 if(!Array.isArray(plan?.regions)||plan.regions.length<1||plan.regions.length>4||!Array.isArray(plan.visualConcerns)||!Array.isArray(plan.qualityConcerns))throw Error('Invalid illustration review');
 let edge=0;for(const r of [...plan.regions].sort((a,b)=>a.top-b.top)){if(!Number.isFinite(r.top)||!Number.isFinite(r.bottom)||r.top<0||r.bottom>1||r.bottom-r.top<.08||Math.abs(r.top-edge)>.002||typeof r.trigger!=='string'||!r.trigger||!summary.includes(r.trigger))throw Error('Invalid illustration reveal');edge=r.bottom;}
 if(Math.abs(edge-1)>.002)throw Error('Incomplete illustration coverage');return plan;
}
