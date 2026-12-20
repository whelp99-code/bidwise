import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceTrends, readWorkspaceTrendHistory } from '../src/server/db/postgres-workspace-trends.mjs';

const now='2026-09-08T03:00:00.000Z';
const revision=(id,noticeOrd,firstObservedAt,extra={})=>({id,noticeOrd,firstObservedAt,revisionTime:'2026-08-01T00:00:00.000Z',disposition:'OLDER',...extra});
const current=(id,firstSeenAt,deadline)=>({id,source:{firstSeenAt},official:{deadline}});

test('14 Korean dates include zero days, first discovery and current scheduled deadline only',()=>{
  const a=createWorkspaceTrends(now);
  a.addCurrent(current('a','2026-09-07T14:59:59.999Z','2026-09-07T15:00:00.000Z'));
  a.addCurrent(current('b','2026-09-07T15:00:00.000Z',null));
  a.addCurrent(current('c','2026-08-25T15:00:00.000Z','2026-08-25T15:00:00.000Z'));
  a.addCurrent(current('d','2026-08-25T14:59:59.999Z','2026-08-25T14:59:59.999Z'));
  const r=a.finish();assert.equal(r.days.length,14);assert.equal(r.from,'2026-08-26');assert.equal(r.to,'2026-09-08');
  assert.deepEqual(r.days[0],{date:'2026-08-26',discovered:1,amended:0,deadline:1});
  assert.deepEqual(r.days.at(-1),{date:'2026-09-08',discovered:1,amended:0,deadline:1});
  assert.equal(r.days.at(-2).discovered,1);assert.equal(r.uncertainty.missingDeadlines,1);assert.equal(r.days[1].discovered,0);
});

test('observed version advances count unique tenders each day; late older revisions and conflicts do not count',()=>{
  const a=createWorkspaceTrends(now);
  for(const [ord,at,extra]of [['002','2026-08-01T00:00:00.000Z',{}],['001','2026-09-06T00:00:00.000Z',{}],['003','2026-09-07T00:00:00.000Z',{}],['004','2026-09-07T01:00:00.000Z',{}],['005','2026-09-08T00:00:00.000Z',{}],['006','2026-09-08T01:00:00.000Z',{disposition:'CONFLICT'}]])a.addRevision(revision('a',ord,at,extra));
  const r=a.finish();assert.equal(r.days.at(-3).amended,0);assert.equal(r.days.at(-2).amended,1);assert.equal(r.days.at(-1).amended,1);assert.equal(r.uncertainty.conflictingRevisions,1);
});

test('simultaneous initial versions, incomparable records and future observations retain uncertainty',()=>{
  const a=createWorkspaceTrends(now),at='2026-09-07T00:00:00.000Z';
  a.addRevision(revision('a','001',at));a.addRevision(revision('a','002',at));
  a.addRevision(revision('a','text','2026-09-08T00:00:00.000Z'));
  a.addRevision(revision('a','003','2026-09-09T00:00:00.000Z'));
  a.addCurrent(current('future','2026-09-08T04:00:00.000Z',null));
  const r=a.finish();assert.equal(r.days.reduce((n,d)=>n+d.amended,0),0);assert.equal(r.days.at(-1).discovered,0);
  assert.equal(r.uncertainty.simultaneousInitialRevisions,1);assert.equal(r.uncertainty.incomparableRevisions,1);assert.equal(r.uncertainty.futureObservations,1);assert.equal(r.historicalCompleteness,'UNKNOWN');
});

test('large decimal ordinals and same-ordinal revision timestamps follow PostgreSQL ordering',()=>{
  const a=createWorkspaceTrends(now);
  a.addRevision(revision('a','9007199254740992','2026-08-01T00:00:00.000Z'));
  a.addRevision(revision('a','9007199254740993','2026-09-06T00:00:00.000Z'));
  a.addRevision(revision('a','9007199254740993','2026-09-07T00:00:00.000Z',{revisionTime:'2026-08-02T00:00:00.000Z'}));
  assert.equal(a.finish().days.reduce((n,d)=>n+d.amended,0),2);
});

test('invalid dates and unsorted revision history fail closed',()=>{
  assert.throws(()=>createWorkspaceTrends('2026-02-30T00:00:00Z'));
  const a=createWorkspaceTrends(now);a.addRevision(revision('a','001',now));
  assert.throws(()=>a.addRevision(revision('a','002','2026-09-07T00:00:00.000Z')),{code:'STATE_INVALID'});
});

test('history read rejects an exhausted budget before opening a cursor and preserves SQL failures',async()=>{
  let calls=0;const client={query:async()=>{calls++;throw new Error('synthetic SQL failure');}};
  await assert.rejects(readWorkspaceTrendHistory(client,createWorkspaceTrends(now),{deadline:performance.now()-1}),{code:'DB_UNAVAILABLE'});assert.equal(calls,0);
  await assert.rejects(readWorkspaceTrendHistory(client,createWorkspaceTrends(now),{deadline:performance.now()+5000}),/synthetic SQL failure/);assert.equal(calls,1);
});
