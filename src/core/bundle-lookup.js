'use strict';

const path = require('node:path');
function normalized(value) { const full = path.resolve(value); return process.platform === 'win32' ? full.toLowerCase() : full; }

// A per-inventory index of authenticated roots; this does not grant ownership
// or validate bundles. Preserve array.find's first registered strict ancestor.
function createBundleLookup(bundles) {
  const roots = new Map();
  for (let index = 0; index < bundles.length; index++) {
    const bundle = bundles[index], root = normalized(bundle.root);
    if (!roots.has(root)) roots.set(root, { index, bundle });
  }
  return (file, excludedRoot) => {
    const excluded = excludedRoot === undefined ? undefined : normalized(excludedRoot);
    let cursor = normalized(file), winner;
    for (;;) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      const match = roots.get(parent);
      if (parent !== excluded && match && (!winner || match.index < winner.index)) winner = match;
      cursor = parent;
    }
    return winner && winner.bundle;
  };
}

function nestedIndex(registered) {
  const registeredRoots = new Map(registered.bundles.map(bundle => [normalized(bundle.root), bundle]));
  const nestedByParent = new Map();
  for (const bundle of registered.bundles) {
    let cursor = normalized(bundle.root), parent;
    for (;;) {
      const above = path.dirname(cursor);
      if (above === cursor) break;
      cursor = above;
      parent = registeredRoots.get(above);
      if (parent) break;
    }
    if (!parent) continue;
    const key = normalized(parent.root);
    if (!nestedByParent.has(key)) nestedByParent.set(key, []);
    nestedByParent.get(key).push(bundle);
  }
  return root => nestedByParent.get(normalized(root)) || [];
}
module.exports = { createBundleLookup, nestedIndex };
