'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {nestedIndex,createBundleLookup} = require('../../src/core/bundle-lookup');
test('nested evidence folders only exclude their own child bundles',()=>{
  const bundles = ['reports','reports/group','reports/group/detail','reports/other'].map(root=>({root}));
  const children = nestedIndex({bundles});
  assert.deepEqual(children('reports'),[bundles[1],bundles[3]]);
  const nested = createBundleLookup(children('reports/group'));
  assert.equal(nested('reports/group/detail/output.json'),bundles[2]);
  assert.equal(nested('reports/group/rogue.txt'),undefined);
  assert.equal(nested('reports/group/details/rogue.txt'),undefined);
  assert.deepEqual(children('reports/group/detail'),[]);
});
