// data.go.kr 15129397, official reference1.1 tables20-34.
// Notice lookups use inqryDiv4 for every business; no caller-supplied URL.
export const OPENING_OPERATIONS=Object.freeze({
 service:'getOpengResultListInfoServc',
 goods:'getOpengResultListInfoThng',
 construction:'getOpengResultListInfoCnstwk',
 foreign:'getOpengResultListInfoFrgcpt',
});
export const OPENING_BUSINESSES=Object.freeze(Object.keys(OPENING_OPERATIONS));
export const supportsOpening=business=>typeof business==='string'&&Object.hasOwn(OPENING_OPERATIONS,business);
