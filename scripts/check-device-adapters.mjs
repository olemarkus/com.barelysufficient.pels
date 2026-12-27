// Integration implementations are private. This source guard includes type-only imports,
// which the compiled dependency graph cannot see, and raw vendor discriminators.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = 'lib/device/deviceAdapterRegistry.ts';
const integration = /^lib\/device\/(tesla|easee|enua|alfen|alfenProline|peblar|myenergi|wallbox|wallboxEv|warp|victron|zaptec|futurehome|amina|goe|keba|monta|garo|chargeAmps|smappee|ocppServer|ocppBridge|oso|adax|hoiax|sma|knx|philipsAir|sensibo|nibe|thermia|stiebel|sessy|anker|zinvolt|marstek|sigenergy|zendure|huawei|solax|fronius|homewizard|heatit|tessie|polestar|hyundaiKia|skoda|eva|stellantis|homeConnect|electroluxAeg|nissan|mercedes)\//u;
const rawCapabilities = new Set([
  'measure_charge_limit_soc', 'target_polestarChargeLimit', 'charge_target_slow',
  'charging_on', 'charging_button', 'charge_mode', 'target_charger_current',
  'measure_charge_current_max', 'measure_charge_current', 'measure_charge_power',
  'measure_charge_power_dc', 'charging_port_cable', 'car_shift_state', 'car_state',
  'measure_current.stationlimit', 'max_current', 'charging_paused', 'peblar_charge_limit', 'zappi_boost_mode',
  'target_temperature.room', 'measure_temperature.room',
  'target_temperature.warmwater_temp', 'measure_temperature.warmwater_temp',
  'target_temperature.warmwater', 'measure_temperature.warmwater',
  'se_onoff',
  'measure_rms_current', 'measure_rms_current_phase_b', 'measure_rms_current_phase_c',
  'remote_control_start_allowed', 'bshc_string.progress', 'bshc_string.remaining_time',
  'measure_applianceState', 'measure_remoteControl', 'measure_timeToEnd',
  'car_plugged', 'car_charging', 'car_at_home', 'onoff_connector', 'onoff_charging',
]);
const vendorDriver = /^(?:homey:app:)?(?:com\.adamnoren\.tessie|com\.coderax\.polestar|com\.hyundai|com\.kia|be\.functor\.skoda|com\.tesla\.car|com\.zaptec|no\.easee|no\.enua|com\.alfen|alfen\.prolinesingle|com\.kylemichiels\.peblar|net\.biseth\.myenergi|nl\.xseth\.wallbox|nl\.luukschakenraad\.wallbox|com\.glumpf\.warp|com\.andresensoft\.warp|com\.victronenergy|no\.futurehome|com\.aminacharging|com\.go-e\.charger|se\.cohen\.keba|se\.oxiecloud\.monta|com\.softblockrefinery\.garo-charger-meter|com\.chargeamps\.halo|com\.smappee|com\.dnetlabs\.ocpp|com\.wisse\.ocppbridge|no\.osoincharge|no\.adax\.smart-heater\.homey-app|no\.hoiax|com\.myuplink:hoiax|sma\.modbus|org\.knx|com\.athom\.philipsair|com\.sensibo|com\.nibe\.myuplink|com\.thermia|stiebel\.heatpump|nl\.sessy|com\.anker\.solix|com\.zinvolt|com\.niewold\.marstek|com\.sigenergy|com\.tweakers\.zendure|com\.huawei\.fusionsolar|com\.msd\.inverter\.solax|se\.andreas\.fronius-modbus-control|com\.homewizard|no\.thermofloor|com\.datek\.eva|com\.martech\.stellantisvehicles|com\.home-connect|com\.electrolux-aeg\.ocp|eu\.nissanconnect|com\.mercedes\.mbapi)(?::|$)/iu;

/** Pure source check, also exercised with adversarial source fixtures. */
export function findDeviceAdapterViolations(file, source) {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const owner = integration.exec(file)?.[1];
  const violations = [];
  const report = (node, reason) => {
    violations.push({ file, line: syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1, reason });
  };
  const checkImport = (node) => {
    if (!ts.isStringLiteralLike(node)) return;
    const specifier = node.text;
    if (!specifier.startsWith('.')) return;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    if (owner && (/^(?:lib\/(?:plan|planInput|executor|observer)|packages\/settings-ui|setup)(?:\/|$)/u.test(resolved)
      || resolved === 'lib/device/deviceAdapterRegistry')) {
      report(node, 'Integration adapters cannot depend on downstream consumers or their registry.');
      return;
    }
    const target = integration.exec(`${resolved}/`);
    if (!target) return;
    if (owner === target[1]) return;
    const entry = new RegExp(`^lib/device/${target[1]}(?:/index(?:\\.ts)?)?$`, 'u');
    if (file === registry && entry.test(resolved)) return;
    report(node, 'Import integration implementations only through their registry.');
  };
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) checkImport(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) checkImport(node.argument.literal);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression) {
      checkImport(node.moduleReference.expression);
    }
    if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) checkImport(argument);
      else if (file.startsWith('lib/device/')) report(node, 'Device imports must be statically resolvable.');
    }
    if (!owner) {
      if (ts.isStringLiteralLike(node) && (rawCapabilities.has(node.text) || vendorDriver.test(node.text))) {
        report(node, 'Interpret raw vendor capabilities and identities inside their integration.');
      }
      if (ts.isIdentifier(node) && rawCapabilities.has(node.text)) {
        report(node, 'Interpret raw vendor capabilities inside their integration.');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(syntax);
  return violations;
}

async function filesIn(directory) {
  const entries = await fs.readdir(path.join(rootDir, directory), { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    if (['test', 'tests', 'node_modules', 'dist'].includes(entry.name)) return [];
    const file = `${directory}/${entry.name}`;
    return entry.isDirectory() ? filesIn(file) : /\.[cm]?tsx?$/u.test(file) ? [file] : [];
  }));
  return nested.flat();
}

async function main() {
  const files = ['app.ts', 'api.ts', ...(await Promise.all(
    ['lib', 'setup', 'flowCards', 'drivers', 'packages', 'widgets'].map(filesIn),
  )).flat()];
  const violations = (await Promise.all(files.map(async (file) => (
    findDeviceAdapterViolations(file, await fs.readFile(path.join(rootDir, file), 'utf8'))
  )))).flat();
  for (const violation of violations) process.stderr.write(`${violation.file}:${violation.line}: ${violation.reason}\n`);
  if (violations.length) process.exitCode = 1;
  else process.stdout.write('device:adapters OK — integration imports and vendor interpretation stay contained.\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
