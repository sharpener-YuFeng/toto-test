'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {nestedIndex, createBundleLookup} = require('../src/core/bundle-lookup');
const root = path.resolve(__dirname,'..');
const areas = ['.','config','dashboard/public','docs','packages/browser-engine',
  'packages/browser-engine/src','scripts','src','src/core','test/public','.github/workflows','adapters'];
const bundles = areas.map(area=>({root:path.resolve(root,area)}));
const children = nestedIndex({bundles});
const ignored = new Set(['.git','node_modules','dashboard/dist','packages/browser-engine/dist']);
const patterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:github_pat_|ghp_|sk-)[a-zA-Z0-9_]{20,}/,
  /\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/,
  /[a-z]:[\\/]Users[\\/]|https?:\/\/[^/\s]+:[^/\s]+@/i,
  /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i,
  /(?:password|api[_-]?key|access[_-]?token)\s*["']?\s*[:=]\s*["'][^"'\n]{12,}["']/i,
];
const violations = new Set();
let count = 0;
function visit(dir, nested) {
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const file = path.join(dir,entry.name);
    const relative = path.relative(root,file).split(path.sep).join('/');
    if (entry.isSymbolicLink()) { violations.add(relative); continue; }
    if (relative === 'var') { violations.add(relative); continue; }
    if (ignored.has(relative) || nested(path.join(file,'_'))) continue;
    if (entry.isDirectory()) { visit(file,nested); continue; }
    count++;
    if ((!/\.(?:js|cjs|ts|json|md|css|html|yml)$/.test(relative) && !['LICENSE','.gitattributes','.gitignore','.env.example','dashboard/public/toto.svg'].includes(relative))
      || ['config/local.json','adapters/local.cjs'].includes(relative)
      || fs.statSync(file).size > 1_000_000) { violations.add(relative); continue; }
    const text = fs.readFileSync(file,'utf8');
    if (text.includes('\0') || patterns.some(pattern=>pattern.test(text))) violations.add(relative);
  }
}
for (const bundle of bundles) {
  if (!fs.existsSync(bundle.root)) continue;
  if (fs.realpathSync(bundle.root) !== bundle.root) throw new Error('Unexpected linked directory');
  visit(bundle.root,createBundleLookup(children(bundle.root)));
}
for (const pkg of Object.values(require('../package-lock.json').packages)) {
  if (pkg.resolved && (new URL(pkg.resolved).origin !== 'https://registry.npmjs.org' || !pkg.integrity))
    violations.add('package-lock.json');
}
console.log('Checked %d files. Review required: %d',count,violations.size);
for (const file of violations) console.error(file);
if (violations.size) process.exitCode=1;
