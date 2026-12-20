'use strict';
const TEST_HEADERS=['message_id','sender','created_at','policy'];
const EVENT_HEADERS=['environment','access_key','request_id','item_index','event_type','status','updated_at','event_id'];
function planTestCancellations(entries,tests,events) {
 if(!Array.isArray(tests?.[0])||TEST_HEADERS.some((x,i)=>tests[0][i]!==x))throw Error('NATIONAL_TEST_SCHEMA_INVALID');
 if(!Array.isArray(events?.[0])||EVENT_HEADERS.some((x,i)=>events[0][i]!==x))throw Error('NATIONAL_EVENT_SCHEMA_INVALID');
 const registry=tests.slice(1).filter(r=>r[1]==='saudesemg@gmail.com'&&r[3]==='AUTO_CANCEL_AFTER_ISSUE_V1');
 const out=[];
 for(const e of entries) {
  if(String(e.environment||'').toLowerCase()!=='production'||e.status!=='ISSUED'||e.provider!=='NATIONAL_ISSUER')continue;
  const matches=registry.filter(r=>r[0]===e.request_id);if(!matches.length)continue;
  if(matches.length!==1||entries.filter(x=>String(x.environment||'').toLowerCase()==='production'&&x.request_id===e.request_id&&String(x.item_index)===String(e.item_index)).length!==1||!/^\d{50}$/.test(String(e.nfse_chave||'')))throw Error('NATIONAL_TEST_IDENTITY_AMBIGUOUS');
  const ev=events.slice(1).filter(r=>r[0]==='production'&&r[1]===e.nfse_chave&&r[4]==='101101');
  if(ev.length>1||(ev.length===1&&(ev[0][2]!==e.request_id||String(ev[0][3])!==String(e.item_index))))throw Error('NATIONAL_EVENT_IDENTITY_AMBIGUOUS');
  if(!ev.length||ev[0][5]!=='CANCELLED')out.push(e);
 }
 return out.slice(0,3);
}
module.exports={planTestCancellations,TEST_HEADERS,EVENT_HEADERS};
