// data.go.kr 15129397 reference1.1 tables4-19: all final-list notice
// lookups use inqryDiv4. sucsfbidAmt is KRW, including foreign procurement.
export const AWARD_CONTRACTS=Object.freeze(Object.fromEntries([
 ['service','Servc'],['goods','Thng'],['construction','Cnstwk'],['foreign','Frgcpt'],
].map(([businessType,suffix])=>[businessType,Object.freeze({
 operationId:'award-'+businessType,businessType,service:'award',currency:'KRW',
 url:'https://apis.data.go.kr/1230000/as/ScsbidInfoService/getScsbidListSttus'+suffix,
})])));
export const supportsFinalWinner=business=>typeof business==='string'&&Object.hasOwn(AWARD_CONTRACTS,business);
