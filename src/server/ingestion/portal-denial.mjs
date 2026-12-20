// Retain only a classification, never upstream text or a key-bearing URL.
export function portalServiceDenied({status,resultCode}={}) {
 const code=typeof resultCode==='string'||typeof resultCode==='number'?String(resultCode).replace(/^0+(?=\d)/,''):null;
 return [400,401,403,404].includes(status)||['20','22','29','30','31'].includes(code);
}
// Caller owns a transaction. Same lock as every per-page quota reservation.
export async function pauseCollectionService(query,service) {
 if(typeof query!=='function'||!['tender','award','contract'].includes(service))throw Error('INVALID_COLLECTION_SERVICE');
 await query('SELECT pg_advisory_xact_lock($1)',[73103002]);
 await query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id LIKE $1",[service+'-%']);
}
