// AST guard for layer edges that dependency-cruiser cannot see: planner peer
// boundaries, operational smart-task independence, the lib/ports leaf rule and
// the widget -> setup ban.
//
// WHY THIS EXISTS: .dependency-cruiser.cjs runs post-compilation
// (tsPreCompilationDeps is unset), so `import type` edges are erased by tsc
// before the cruiser ever sees the graph. Rules such as `no-plan-to-smarttasks`,
// `no-plan-to-executor` and `no-plan-to-device` therefore only catch VALUE
// imports; a type-only edge would compile and pass `arch:check` silently.
//
// This guard asserts, covering value AND type imports in every specifier shape:
//   - ZERO import edges from lib/plan/** to objectives, executor or diagnostics
//     modules, and none to lib/device/** other than the two producer seams the
//     `no-plan-to-device` cruiser rule allows (deviceActionProjection,
//     deviceResidualKw). The planner names diagnostics only through
//     lib/ports/deviceDiagnosticsRecorder.ts and lib/ports/deviceOverviewLog.ts.
//   - ZERO edges from the operational smart-task core to diagnostic/reporting
//     producers or delivery report contracts.
//   - lib/ports/** imports nothing under lib/ except lib/ports, lib/planContract,
//     lib/utils and lib/logging. Ports are the leaf contracts peers share; an
//     upward edge from a port would make every importer depend on that peer.
//   - lib/diagnostics/** imports from lib/plan/** only the plan output it reports
//     on: planTypes and the planTemperatureDevice guard that narrows it.
//     Diagnostics reads a finished plan; it never calls planner rules.
//   - widgets/** imports nothing from setup/. The widget api handlers run
//     app-side and reach domain modules directly; setup only wires.
// Flipping tsPreCompilationDeps to true was deliberately rejected (it surfaces
// ~18 pre-existing type-only no-circular violations and doubles the cruised
// graph).
//
// Implementation uses the TypeScript compiler API rather than a raw-text
// regex. The AST natively ignores comments (so a commented-out import never
// false-positives) and exposes every specifier shape:
//   - import ... from '...'            (ImportDeclaration)
//   - export ... from '...'            (ExportDeclaration with moduleSpecifier)
//   - import X = require('...')         (ImportEqualsDeclaration)
//   - import('...') / require('...')    (CallExpression; static string/template only)
//   - type X = import('...').Foo        (ImportTypeNode; type-position import)
// Computed dynamic import()/require() arguments are rejected outright: a source
// guard cannot prove which layer a runtime expression will address.
// A static repository specifier is resolved lexically from its importer and is
// an offender only when its target breaks the importer's scope rule. Bare
// package specifiers are outside this repository boundary and remain allowed.
//
// With no arguments every scope is scanned. `--plan=DIR`, `--ports=DIR` and
// `--widgets=DIR` scan only the named scopes, each from DIR, so a fixture can
// exercise one rule (test/integration/planPeerSourceGuard.test.ts).
//
// This guard runs in `ci:checks` (the pre-push hook and the CI checks job),
// NOT the pre-commit hook (which only runs lint-staged +
// scripts/pre-commit-extra-checks.mjs).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const scopeArgs = new Map();
for (const arg of process.argv.slice(2)) {
  const match = /^--(plan|ports|widgets|diagnostics)=(.+)$/.exec(arg);
  if (match === null) {
    process.stderr.write(`Unknown argument '${arg}'. Use --plan=DIR, --ports=DIR, --widgets=DIR or --diagnostics=DIR.\n`);
    process.exit(2);
  }
  scopeArgs.set(match[1], path.resolve(match[2]));
}
const scanAll = scopeArgs.size === 0;
const scopeDir = (name, defaultDir) => (scanAll ? defaultDir : scopeArgs.get(name));

const planDir = scopeDir('plan', path.join(rootDir, 'lib', 'plan'));
const portsDir = scopeDir('ports', path.join(rootDir, 'lib', 'ports'));
const widgetsDir = scopeDir('widgets', path.join(rootDir, 'widgets'));
const diagnosticsDir = scopeDir('diagnostics', path.join(rootDir, 'lib', 'diagnostics'));

const libDir = path.join(rootDir, 'lib');
const setupDir = path.join(rootDir, 'setup');

const forbiddenPeerDirs = ['objectives', 'executor', 'diagnostics', 'device']
  .map((peer) => path.join(libDir, peer));
// The producer seams `no-plan-to-device` in .dependency-cruiser.cjs allows.
const allowedPlanDeviceTargets = ['deviceActionProjection', 'deviceResidualKw']
  .map((name) => path.join(libDir, 'device', name));
// The plan output diagnostics reports on, and the guard that narrows it.
const realPlanDir = path.join(libDir, 'plan');
const allowedDiagnosticsPlanTargets = ['planTypes', 'planTemperatureDevice']
  .map((name) => path.join(realPlanDir, name));
const allowedPortTargetDirs = ['ports', 'planContract', 'utils', 'logging']
  .map((dir) => path.join(libDir, dir));

function isWithin(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

const withoutExtension = (target) => target.replace(/\.(?:[cm]?[jt]sx?)$/, '');

const taskCoreDir = path.join(rootDir, 'lib', 'objectives', 'deferredObjectives');
const taskCoreNames = [
  'taskEvaluation', 'taskDeliveryState', 'taskCompletion', 'admission', 'priorityAllocation', 'horizonPlanner', 'contentionOverlay', 'replanReason',
];
const forbiddenTaskReportingTargets = [
  'diagnosticTypes', 'diagnosticFields', 'freshDiagnostic',
  'frozenDiagnostic', 'completionDiagnostic', 'deliveryEvidence',
].map((name) => path.join(taskCoreDir, name));
forbiddenTaskReportingTargets.push(path.join(rootDir, 'packages', 'contracts', 'src', 'taskDelivery'));

function isForbiddenPlanTarget(target) {
  if (allowedPlanDeviceTargets.includes(withoutExtension(target))) return false;
  return forbiddenPeerDirs.some((directory) => isWithin(directory, target));
}

function isForbiddenPortTarget(target) {
  if (!isWithin(libDir, target) || isWithin(portsDir, target)) return false;
  return !allowedPortTargetDirs.some((directory) => isWithin(directory, target));
}

function isForbiddenDiagnosticsTarget(target) {
  return isWithin(realPlanDir, target) && !allowedDiagnosticsPlanTargets.includes(withoutExtension(target));
}

function isForbiddenPeerSpecifier(importerPath, text) {
  const isRelative = text === '.' || text === '..' || text.startsWith('./') || text.startsWith('../');
  if (!isRelative && !path.isAbsolute(text)) return false;
  const resolvedTarget = path.resolve(path.dirname(importerPath), text);
  if (planDir !== undefined && isWithin(planDir, importerPath)) return isForbiddenPlanTarget(resolvedTarget);
  if (portsDir !== undefined && isWithin(portsDir, importerPath)) return isForbiddenPortTarget(resolvedTarget);
  if (widgetsDir !== undefined && isWithin(widgetsDir, importerPath)) return isWithin(setupDir, resolvedTarget);
  if (diagnosticsDir !== undefined && isWithin(diagnosticsDir, importerPath)) {
    return isForbiddenDiagnosticsTarget(resolvedTarget);
  }
  return forbiddenTaskReportingTargets.includes(withoutExtension(resolvedTarget));
}

// Extract a fully static specifier, or null when runtime evaluation is needed.
function specifierText(node) {
  if (node === undefined) return null;
  if (ts.isStringLiteralLike(node)) return node.text;
  // No-substitution template literal: `import(\`...\`)`
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function collectOffenders(sourceFile, importerPath, relPath, offenders) {
  const record = (node, text) => {
    if (text !== null && isForbiddenPeerSpecifier(importerPath, text)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      offenders.push({ file: relPath, line: line + 1, specifier: text });
    }
  };

  const visit = (node) => {
    // import ... from '...'  /  export ... from '...'
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier !== undefined
    ) {
      record(node.moduleSpecifier, specifierText(node.moduleSpecifier));
    }

    // import X = require('...')
    if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
    ) {
      const arg = node.moduleReference.expression;
      record(arg, specifierText(arg));
    }

    // TYPE-position import: `type X = import('...').Foo` / `let v: import('...').Bar`
    // (ImportTypeNode). Its `argument` is a LiteralTypeNode wrapping a string
    // literal — NOT a CallExpression, so the dynamic-import branch below misses
    // it. This is the exact `import type`-erased edge this guard exists to catch.
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const literal = node.argument.literal;
      record(literal, specifierText(literal));
    }

    // import('...') / require('...')  (string OR template-literal argument)
    if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDynamicImport || isRequire) {
        const arg = node.arguments[0];
        const text = specifierText(arg);
        if (text === null) {
          const locationNode = arg ?? node;
          const { line } = sourceFile.getLineAndCharacterOfPosition(locationNode.getStart(sourceFile));
          offenders.push({
            file: relPath,
            line: line + 1,
            specifier: `<non-static ${isDynamicImport ? 'import()' : 'require()'}>`,
          });
        } else {
          record(arg, text);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
}

async function collectTsFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return collectTsFiles(full);
      return entry.isFile() && /\.tsx?$/.test(entry.name) ? [full] : [];
    }),
  );
  return files.flat();
}

const scannedDirs = [planDir, portsDir, widgetsDir, diagnosticsDir].filter((dir) => dir !== undefined);
const files = [
  ...(await Promise.all(scannedDirs.map(collectTsFiles))).flat(),
  ...(scanAll ? taskCoreNames.map((name) => path.join(taskCoreDir, `${name}.ts`)) : []),
];
const offenders = [];

for (const file of files) {
  const source = await fs.readFile(file, 'utf8');
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  collectOffenders(sourceFile, file, path.relative(rootDir, file), offenders);
}

if (offenders.length > 0) {
  process.stderr.write(
    'Architecture boundary violation (layer edge source guard):\n'
    + 'lib/plan/** must not import objectives, executor, diagnostics or device modules (except the\n'
    + 'deviceActionProjection and deviceResidualKw seams) — value OR type imports.\n'
    + 'Operational smart-task core must not import diagnostic/reporting producers or delivery report contracts.\n'
    + 'lib/ports/** may import under lib/ only lib/ports, lib/planContract, lib/utils and lib/logging.\n'
    + 'lib/diagnostics/** may import from lib/plan/** only planTypes and planTemperatureDevice.\n'
    + 'widgets/** must not import setup/.\n'
    + 'dependency-cruiser runs post-compilation and cannot see `import type` edges,\n'
    + 'so this AST guard enforces the boundary. Offending import(s):\n',
  );
  for (const { file, line, specifier } of offenders) {
    process.stderr.write(`  ${file}:${line}  imports '${specifier}'\n`);
  }
  process.exit(1);
}

process.stdout.write(
  'arch:grep OK — no lib/plan -> objectives/executor/diagnostics/device import edges beyond the device seams, '
  + 'no smart-task core -> reporting edges, no lib/ports -> upper-layer edges, no lib/diagnostics -> planner rule edges and no widgets -> setup edges '
  + `(${files.length} files scanned)\n`,
);
