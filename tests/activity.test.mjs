import test from 'node:test';
import assert from 'node:assert/strict';
import {shouldCount} from '../dist/activity.js';
const base = {active:true,focused:true,visible:true,locked:false};
const video = {...base,mode:'media',playing:true,buffering:false};
test('foreground playback',()=>assert.equal(shouldCount(video),true));
for (const patch of [{active:false},{focused:false},{visible:false},{locked:true},{playing:false},{buffering:true}]) {
  test(JSON.stringify(patch),()=>assert.equal(shouldCount({...video,...patch}),false));
}
for (const idleMs of [89999,90000]) test(`idle ${idleMs}`,()=>assert.equal(shouldCount({...base,mode:'interaction',timeoutMs:90000,idleMs}),idleMs===89999));
