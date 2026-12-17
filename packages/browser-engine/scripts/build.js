'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const packageRoot = path.resolve(__dirname, '..');
const configPath = path.join(packageRoot, 'tsconfig.json');
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
if (configFile.error) {
  console.error(ts.formatDiagnosticsWithColorAndContext([configFile.error], {
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => ts.sys.newLine,
  }));
  process.exit(1);
}

const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, packageRoot);
if (parsed.errors.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(parsed.errors, {
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => ts.sys.newLine,
  }));
  process.exit(1);
}

const distPath = path.resolve(packageRoot, 'dist');
if (!distPath.startsWith(`${packageRoot}${path.sep}`)) throw new Error('Refusing to clean an output directory outside packageRoot');
fs.rmSync(distPath, { recursive: true, force: true });
const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => ts.sys.newLine,
  }));
  process.exit(1);
}
const emit = program.emit();
if (emit.emitSkipped || emit.diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(emit.diagnostics, {
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => ts.sys.newLine,
  }));
  process.exit(1);
}
console.log(`[browser-engine] compiled ${parsed.fileNames.length} TypeScript files with TypeScript ${ts.version}`);
