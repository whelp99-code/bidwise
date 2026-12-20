// Official contract-service uses ntceNo. Preserve exact identity, never split
// suffixes, uppercase, coerce numbers, or infer a notice order from its length.
const valid = v => typeof v === 'string' && /^[A-Za-z0-9-]{1,200}$/.test(v) && !v.includes('REDACTED');
const missing = v => v === undefined || v === null || v === '';
export function contractNoticeReference(raw) {
  const official=raw?.ntceNo,legacy=raw?.bidNtceNo;
  if (!missing(official) && !valid(official) || !missing(legacy) && !valid(legacy)) return {noticeNo:null,sourceField:null,status:'INVALID'};
  if (!missing(official) && !missing(legacy) && official!==legacy) return {noticeNo:null,sourceField:null,status:'CONFLICT'};
  if (!missing(official)) return {noticeNo:official,sourceField:'ntceNo',status:'REFERENCE_ONLY'};
  if (!missing(legacy)) return {noticeNo:legacy,sourceField:'bidNtceNo',status:'REFERENCE_ONLY'};
  return {noticeNo:null,sourceField:null,status:'UNKNOWN'};
}
