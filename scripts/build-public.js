'use strict';

const { copyFileSync, mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const dashboard = join(__dirname, '..', 'dashboard');
const source = join(dashboard, 'public');
const destination = join(dashboard, 'dist');

mkdirSync(destination, { recursive: true });
for (const file of [
  'index.html',
  'app.js',
  'style.css',
  'toto.svg',
  'projects.js',
  'batch.js',
  'knowledge.js',
  'review.js',
]) {
  const input = readFileSync(join(source, file));
  if (!input.length) throw new Error('Empty asset: ' + file);
  copyFileSync(join(source, file), join(destination, file));
  if (!input.equals(readFileSync(join(destination, file)))) throw new Error('Build mismatch: ' + file);
}
