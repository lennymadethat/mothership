'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openQueue } = require('./durable-queue');
function fixture(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-proof-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return path.join(dir, 'queue.json'); }
const item = (id, prompt = 'read both uploads') => ({ id, prompt, attachments: [{ path: 'one.png' }, { path: 'two.pdf' }], ts: 1 });
test('accepted work survives reconnect/restart, with identities, order and every attachment', t => {
 const file = fixture(t); let q = openQueue(file); q.accept('a', item('1')); q.accept('a', item('2')); q.accept('b', item('1'));
 q = openQueue(file); assert.deepEqual(q.queues.a.map(r=>r.id), ['1','2']); assert.equal(q.queues.a[0].attachments.length, 2);
 assert.equal(q.accept('a', item('1')).duplicate, true); assert.throws(()=>q.accept('a', item('1','different')), /different work/);
 assert.equal(q.claim('a').id,'1'); assert.equal(q.claim('a'),null); assert.equal(q.claim('b').id,'1');
 q.finish('a','1','completed'); assert.equal(q.claim('a').id,'2');
});
test('crash after start holds ambiguous work for review without blocking later conversation work', t => {
 const file=fixture(t); let q=openQueue(file); q.accept('a',item('1')); q.accept('a',item('2')); q.claim('a');
 q=openQueue(file); assert.equal(q.queues.a[0].state,'uncertain'); assert.equal(q.claim('a').id,'2','a held request never freezes the card');
 q.finish('a','2','completed'); assert.equal(q.claim('a'),null);
 assert.throws(()=>q.retry('a','1'),/Review/); q.retry('a','1',{reviewed:true}); assert.equal(q.claim('a').id,'1');
});
test('capacity holds wait for retry; a plain failure is final and leaves the tray', t => {
 const file=fixture(t); let q=openQueue(file); q.accept('a',item('1')); q.claim('a'); q.finish('a','1','capacity','quota reset tomorrow');
 q=openQueue(file); assert.equal(q.claim('a'),null); assert.equal(q.queues.a[0].reason,'quota reset tomorrow');
 q.retry('a','1'); q.claim('a'); q.finish('a','1','failed','invalid response'); assert.equal(q.claim('a'),null);
 assert.equal(q.queues.a,undefined); assert.throws(()=>q.retry('a','1'),/retained/);
});
test('one failed or capped turn never freezes the messages sent after it', t => {
 const q=openQueue(fixture(t)); q.accept('a',item('1')); q.accept('a',item('2')); q.accept('a',item('3'));
 q.claim('a'); q.finish('a','1','failed','server error'); assert.equal(q.claim('a').id,'2');
 q.finish('a','2','capacity','all capped'); assert.equal(q.claim('a').id,'3');
});
test('capacity holds re-enter the line on their own after the wait, a bounded number of times', t => {
 let clock=0; const q=openQueue(fixture(t),{now:()=>clock}); q.accept('a',item('1')); q.claim('a'); q.finish('a','1','capacity','capped');
 clock=500; assert.deepEqual(q.requeueCapacity(1000,2),[]);
 clock=1000; assert.deepEqual(q.requeueCapacity(1000,2),['a']); assert.equal(q.get('a','1').state,'waiting');
 q.claim('a'); q.finish('a','1','capacity','capped'); clock=2000; assert.deepEqual(q.requeueCapacity(1000,2),['a']);
 q.claim('a'); q.finish('a','1','capacity','capped'); clock=9000; assert.deepEqual(q.requeueCapacity(1000,2),[],'stops after maxTries');
 assert.equal(q.get('a','1').state,'capacity');
});
test('edit/cancel persist, clear protects active work, and completion is deduplicated', t => {
 const file=fixture(t); const q=openQueue(file); q.accept('a',item('1')); q.accept('a',item('2')); q.claim('a');
 assert.throws(()=>q.cancel('a','1'),/protected/); assert.throws(()=>q.edit('a','1','new'),/cannot be edited/);
 q.edit('a','2','updated'); assert.equal(openQueue(file).get('a','2').prompt,'updated');
 q.clear('a'); assert.equal(q.active('a').id,'1'); assert.equal(q.get('a','2').state,'cancelled');
 q.finish('a','1','completed'); assert.equal(q.accept('a',item('1')).duplicate,true);
});
test('failed durable write never acknowledges or changes memory', t => {
 const file=fixture(t); const io={...fs,renameSync(){throw Error('disk blocked');}}; const q=openQueue(file,{io});
 assert.throws(()=>q.accept('a',item('1')),/disk blocked/); assert.equal(q.get('a','1'),null);
});
test('corrupt journal is retained and fails closed instead of dropping accepted work', t => {
 const file=fixture(t); fs.writeFileSync(file,'{"version":'); assert.throws(()=>openQueue(file),/refusing new work/); assert.equal(fs.readFileSync(file,'utf8'),'{"version":');
});

test('bounded slots allow independent conversations and resume as a slot completes', t => {
 const q=openQueue(fixture(t),{maxActive:2});
 for(const key of ['a','b','c'])q.accept(key,item('1'));
 assert(q.claim('a'));assert(q.claim('b'));assert.equal(q.hasCapacity(),false);assert.equal(q.claim('c'),null);
 q.finish('a','1','completed');assert(q.claim('c'));assert.equal(q.active('b').id,'1');
});

test('heartbeats persist while a runner is observed live; a missing expired runner is held, never replayed', t => {
 let clock=1000;const file=fixture(t),q=openQueue(file,{now:()=>clock,leaseMs:2000,maxActive:1});
 q.accept('a',item('1'));q.accept('a',item('2'));const claimed=q.claim('a');
 assert.equal(claimed.lease.expiresAt,3000);assert.ok(claimed.lease.owner);
 clock=2500;q.maintain(()=>true);assert.equal(JSON.parse(fs.readFileSync(file)).records[0].lease.expiresAt,4500);
 clock=4501;q.maintain(()=>true);assert.equal(q.active('a').id,'1','elapsed time alone cannot replace a live runner');
 clock=5000;q.maintain(()=>false);assert.equal(q.active('a').id,'1','brief observation gap preserves the lease');
 clock=6502;assert.deepEqual(q.maintain(()=>false),['a']);assert.equal(q.get('a','1').state,'uncertain');
 assert.equal(q.claim('a').id,'2','held work does not block the next message');q.finish('a','2','completed');
 assert.throws(()=>q.retry('a','1'),/Review/);q.retry('a','1',{reviewed:true});assert.notEqual(q.claim('a').lease.id,claimed.lease.id);
});

test('late completion cannot resurrect cancelled or completed work', t => {
 const q=openQueue(fixture(t));q.accept('a',item('1'));q.claim('a');q.finish('a','1','completed');
 assert.equal(q.finish('a','1','failed').state,'completed');
 q.accept('b',item('1'));q.claim('b');q.clear('b',{includeActive:true});assert.equal(q.finish('b','1','completed').state,'cancelled');
 q.accept('c',item('1'));assert.throws(()=>q.finish('c','1','completed'),/Only active/);
});
