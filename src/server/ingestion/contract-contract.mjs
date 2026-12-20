// data.go.kr 15129427 reference1.0: list request/response tables
// goods4/5, construction24/25, service44/45, foreign68/69 (zero-based).
export const CONTRACT_CONTRACTS=Object.freeze(Object.fromEntries([
 ['service','Servc','cntrctNm'],['goods','Thng','cntrctNm'],
 ['construction','Cnstwk','cnstwkNm'],['foreign','Frgcpt','cntrctNm'],
].map(([businessType,suffix,titleField])=>[businessType,Object.freeze({
 operationId:'contract-'+businessType,businessType,service:'contract',titleField,
 url:'https://apis.data.go.kr/1230000/ao/CntrctInfoService/getCntrctInfoList'+suffix,
 dateDivision:1,identityDivision:2,
})])));
export const supportsContract=business=>typeof business==='string'&&Object.hasOwn(CONTRACT_CONTRACTS,business);
// dcsn-only rows may be stored, but dcsn is never sent as an unty lookup key.
export function contractIdentity(raw){
 const missing=v=>v===undefined||v===null||v==='';
 for(const name of ['untyCntrctNo','dcsnCntrctNo']){
  const value=raw?.[name];
  if(!missing(value)&&(typeof value!=='string'||!/^[A-Za-z0-9-]{1,40}$/.test(value)||value.includes('REDACTED')))throw Object.assign(new Error('NORMALIZATION_FAILED'),{code:'NORMALIZATION_FAILED'});
 }
 const field=!missing(raw?.untyCntrctNo)?'untyCntrctNo':!missing(raw?.dcsnCntrctNo)?'dcsnCntrctNo':null;
 if(!field)throw Object.assign(new Error('NORMALIZATION_FAILED'),{code:'NORMALIZATION_FAILED'});
 return {field,value:raw[field]};
}
const decimal=value=>typeof value==='string'&&value.length<=25&&/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)?value.replaceAll(',',''):null;
// Keep exact decimal strings: no exchange rate, currency guessing, total/current
// substitution or precision loss. A zero total is not the current-period amount.
export function contractAmounts(raw,businessType){
 if(!supportsContract(businessType))throw Object.assign(new Error('NORMALIZATION_FAILED'),{code:'NORMALIZATION_FAILED'});
 const pair=(field,currencyField)=>({value:decimal(raw?.[field]),currency:businessType==='foreign'?(typeof raw?.[currencyField]==='string'&&/^[A-Z]{3}$/.test(raw[currencyField])?raw[currencyField]:null):'KRW'});
 return {total:pair('totCntrctAmt','totCntrctAmtCrncy'),current:pair('thtmCntrctAmt','thtmCntrctAmtCrncy')};
}
