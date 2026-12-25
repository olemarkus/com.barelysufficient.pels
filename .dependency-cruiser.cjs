/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'smart-task-write-rules-use-resolved-inputs',
      comment: 'Task write validation receives device and grant facts from the request owner.',
      severity: 'error',
      from: { path: '^lib/objectives/deferredObjectives/smartTaskWriteValidation[.]ts$' },
      to: { pathNot: '^(packages/(contracts|shared-domain)/src/|lib/objectives/deferredObjectives/limitGrantGate[.]ts$)' },
    },
    {
      name: 'smart-task-grant-rule-has-no-store-access',
      comment: 'Only request owners can read standing grants from persistence.',
      severity: 'error',
      from: { path: '^lib/objectives/deferredObjectives/limitGrantGate[.]ts$' },
      to: { pathNot: '^(packages/(contracts|shared-domain)/src/|lib/logging/)' },
    },
    {
      name: 'charging-phase-control-is-a-leaf',
      comment: 'Phase-control claims and transitions consume typed ports, never concrete runtime peers.',
      severity: 'error',
      from: { path: '^lib/chargingPhases/' },
      to: { path: '^lib/', pathNot: '^lib/(chargingPhases|ports|utils|logging)/' },
    },
    {
      name: 'no-peers-to-charging-phase-owner',
      comment: 'Setup constructs the phase owner; runtime peers consume its port and resolved planning facts.',
      severity: 'error',
      from: { path: '^lib/', pathNot: '^lib/chargingPhases/' },
      to: { path: '^lib/chargingPhases/' },
    },
    {
      name: 'no-schedules-to-control-or-wiring',
      comment: 'Timed actions call existing task/mode commands; the scheduler never reaches planner/device control or setup.',
      severity: 'error',
      from: { path: '^lib/schedules/' },
      to: { path: '^(setup/|app\\.ts|lib/(app|plan|planInput|observer|device|executor|actuator|power|home)/)' },
    },
    {
      name: 'phase-footprint-is-a-leaf',
      comment: 'Device phase footprint resolution is a pure rule over facts the producer reads from their owners; '
        + 'it must not reach device, observer, power or planner modules.',
      severity: 'error',
      from: { path: '^lib/phaseFootprint/' },
      to: { pathNot: '^(lib/phaseFootprint/|packages/(contracts|shared-domain|planner-types)/src/)' },
    },
    {
      name: 'no-circular',
      comment: 'Prevent circular dependencies.',
      severity: 'error',
      from: { path: '^(app\\.ts|flowCards/|drivers/|lib/|setup/|packages/(settings-ui|contracts|shared-domain|planner-types)/src/)' },
      to: { circular: true },
    },
    {
      name: 'no-runtime-to-tests',
      comment: 'Runtime code must stay isolated from tests.',
      severity: 'error',
      from: { path: '^(app\\.ts|flowCards/|drivers/|lib/|setup/|packages/(settings-ui|contracts|shared-domain|planner-types)/src/)' },
      to: { path: '^(test/|tests/|packages/settings-ui/(test|tests)/)' },
    },
    {
      name: 'no-backend-to-settings-ui',
      comment: 'Backend runtime must not depend on UI code.',
      severity: 'error',
      from: { path: '^(app\\.ts|api\\.ts|flowCards/|drivers/|lib/|setup/)' },
      to: { path: '^packages/settings-ui/' },
    },
    {
      name: 'no-settings-ui-to-runtime',
      comment: 'Settings UI must consume shared contracts, not runtime internals.',
      severity: 'error',
      from: { path: '^packages/settings-ui/src/' },
      to: { path: '^(app\\.ts|api\\.ts|flowCards/|drivers/|lib/|setup/)' },
    },
    {
      name: 'no-domain-to-app-layer',
      comment: 'Domain modules should not depend on app wiring.',
      severity: 'error',
      from: { path: '^lib/(battery|device|power|objectives|plan|price|dailyBudget|observer|executor|actuator|weather|solar|home|thermostat|diagnostics)/' },
      to: { path: '^lib/app/' },
    },
    {
      name: 'no-domain-to-plan-input-integration',
      comment: 'Planner-input production is a one-way integration layer above peer domains; peers may not depend back on it.',
      severity: 'error',
      from: { path: '^lib/(battery|device|power|objectives|plan|price|dailyBudget|observer|executor|actuator|weather|solar|home|thermostat)/' },
      to: { path: '^lib/planInput/' },
    },
    {
      name: 'no-plan-input-to-app-layer',
      comment: 'Planner-input production receives narrow owner reads from setup and must never import AppContext from the app layer.',
      severity: 'error',
      from: { path: '^lib/planInput/' },
      to: { path: '^lib/app/' },
    },
    {
      name: 'no-plan-solar-coupling',
      comment: 'The curtailment-surplus term crosses from lib/solar into lib/plan only as a flat '
        + 'injected getter (setup/appInit/wireCurtailmentSurplus.ts): the planner must never import '
        + 'the estimator (or its constants — the {gate 0.30, hardOff 0.35} pairing is maintained by '
        + 'comment, not a shared constant), and the estimator must never reach into planner state.',
      severity: 'error',
      from: { path: '^lib/plan/' },
      to: { path: '^lib/solar/' },
    },
    {
      name: 'no-plan-to-thermostat',
      comment: 'The planner decides outcomes (keep, lift for surplus, limit) and reads the setpoint each '
        + 'outcome commands from the TemperatureSetpoints its builder seam returns. It must never compute '
        + 'a setpoint or order two of them, because that order depends on whether a device heats or '
        + 'cools and the planner is not told. lib/thermostat is where that happens; the planner reaching '
        + 'into it would put the direction back inside the planner.',
      severity: 'error',
      from: { path: '^lib/plan/' },
      to: { path: '^lib/thermostat/' },
    },
    {
      name: 'no-thermostat-to-peer-except-price',
      comment: 'lib/thermostat resolves the owner\'s temperature intent into setpoints before the planner. '
        + 'It reads the price level it shifts by (lib/price) and nothing else from the domain peers: the '
        + 'mode targets, settings, direction and shed limit arrive as reads bound by setup wiring.',
      severity: 'error',
      from: { path: '^lib/thermostat/' },
      to: { path: '^lib/(tariff|battery|device|power|plan|dailyBudget|objectives|observer|executor|actuator|weather|solar|home)/' },
    },
    {
      name: 'no-solar-to-plan',
      comment: 'Reverse direction of no-plan-solar-coupling: lib/solar producers stay SDK-free and '
        + 'planner-free; the plan engine state they need (surplus-lift engaged) arrives as a flat '
        + 'injected getter from setup wiring.',
      severity: 'error',
      from: { path: '^lib/solar/' },
      to: { path: '^lib/plan/' },
    },
    {
      name: 'no-lib-to-setup',
      comment: 'setup/ hosts app-specific wiring classes (constructor of services, '
        + 'observers, registrars). Domain code under lib/** and shared packages must '
        + 'never depend on setup/ — the arrow always points from setup/ down into '
        + 'the libraries it wires.',
      severity: 'error',
      from: { path: '^(lib/|packages/)' },
      to: { path: '^setup/' },
    },
    {
      name: 'flowcards-no-settings-or-drivers',
      comment: 'Flow cards should stay app-runtime focused.',
      severity: 'error',
      from: { path: '^flowCards/' },
      to: { path: '^(packages/settings-ui/|drivers/)' },
    },
    {
      name: 'drivers-no-settings-or-tests',
      comment: 'Driver runtime should not pull UI/test modules.',
      severity: 'error',
      from: { path: '^drivers/' },
      to: { path: '^(packages/settings-ui/|test/|tests/)' },
    },
    {
      name: 'no-app-imports-from-non-entry',
      comment: 'Only entry points and tests can import app.ts.',
      severity: 'error',
      from: {
        pathNot: '^(app\\.ts|test/|tests/|scripts/|playwright\\.config\\.ts|jest\\.config.*\\.cjs|packages/settings-ui/src/)',
      },
      to: { path: '^app\\.ts$' },
    },
    {
      name: 'no-widget-to-runtime-except-node-entries',
      comment: 'Widget source must stay browser-safe: the public/** bundle runs in '
        + 'Homey\'s widget WebView, and types/preview-fixtures/render helpers feed it. '
        + 'These must consume only shared contracts/shared-domain and sibling widget '
        + 'files — never the app runtime (app.ts, flowCards/, drivers/, lib/, setup/). '
        + 'The only exception is a widget\'s node entries, which run in the app process '
        + 'when the widget requests data: api.ts (the Homey API handler) and the '
        + '*WidgetPayload.ts builders may bridge to lib helpers (e.g. '
        + 'create_smart_task/src/api.ts imports lib/objectives/deferredObjectives; '
        + 'plan_budget/src/planPriceWidgetPayload.ts imports lib/dailyBudget types). '
        + 'This catches only DIRECT public->runtime edges. The transitive '
        + 'public/** -> *WidgetPayload.ts -> lib path is closed separately by the '
        + 'no-public-to-node-entry rule below (which forbids public/** from importing '
        + 'the lib-bridging node entries at all), so a future VALUE import in a node '
        + 'builder can never reach the WebView bundle.',
      severity: 'error',
      from: {
        path: '^widgets/[^/]+/src/',
        pathNot: '^widgets/[^/]+/src/(api\\.ts|[^/]*WidgetPayload\\.ts)$',
      },
      to: { path: '^(app\\.ts|flowCards/|drivers/|lib/|setup/)' },
    },
    {
      name: 'no-public-to-node-entry',
      comment: 'The public/** WebView bundle must not import a widget\'s node entries '
        + '(api.ts, *WidgetPayload.ts). Those are the only widget files allowed to '
        + 'bridge to the app runtime (lib/, etc.), so a VALUE import of one into the '
        + 'browser bundle would transitively pull runtime code into the WebView while '
        + 'the no-widget-to-runtime-except-node-entries rule (which only sees DIRECT '
        + 'public->runtime edges) stays green. Browser-safe constants and types the '
        + 'public bundle needs live in packages/shared-domain/ or in sibling modules '
        + '(*WidgetTypes.ts) the node entries also import — never the other way round. '
        + 'NB: tsPreCompilationDeps is unset, so this catches VALUE imports (the ones '
        + 'that actually bundle); type-only public->node-entry edges are erased and '
        + 'harmless.',
      severity: 'error',
      from: { path: '^widgets/[^/]+/src/public/' },
      to: { path: '^widgets/[^/]+/src/(api\\.ts|[^/]*WidgetPayload\\.ts)$' },
    },
    {
      name: 'no-public-reaches-runtime',
      comment: 'Belt-and-suspenders transitive closure for the WebView bundle. The '
        + 'two rules above forbid the DIRECT public->runtime and public->node-entry '
        + 'edges, but a longer sibling chain could still smuggle runtime code into the '
        + 'browser bundle — e.g. public/** -> a sibling module -> *WidgetPayload.ts '
        + '-> lib: a sibling module value-importing a node builder is caught by '
        + 'neither direct rule (the sibling->builder hop targets a sibling widget '
        + 'file, and the builder->lib hop is the sanctioned node-entry exception). '
        + 'This rule forbids public/** from REACHING the app runtime by ANY '
        + 'value-import path, so no future intermediate hop can reopen the hole while '
        + 'arch:check stays green. tsPreCompilationDeps is unset, so reachability '
        + 'follows the value imports that actually bundle; type-only edges are erased.',
      severity: 'error',
      from: { path: '^widgets/[^/]+/src/public/' },
      to: {
        path: '^(app\\.ts|flowCards/|drivers/|lib/|setup/)',
        reachable: true,
      },
    },
    {
      name: 'no-runtime-value-deps-on-contracts',
      comment: '@pels/contracts is types-only AT RUNTIME: scripts/sanitize-homey-build.mjs '
        + 'deletes packages/contracts from the packaged app, so any VALUE import from code '
        + 'that ships in the bundle (app.ts, api.ts, lib/**, setup/**, flowCards/**, '
        + 'drivers/**, packages/shared-domain/**) crashes the app at '
        + 'boot with MODULE_NOT_FOUND (prod outage 2026-06-12, suggestDailyBudget.ts -> '
        + 'dailyBudgetConstants). tsPreCompilationDeps is unset, so this cruise sees only '
        + 'post-compilation (value) imports - `import type` stays legal and erased. A value '
        + 'both the runtime and the settings UI need lives in packages/shared-domain, which '
        + 'ships (e.g. shared-domain/src/settings/settingsKeys.ts, dailyBudgetSettings.ts). '
        + 'A value only the runtime needs stays in lib/, keyed by the contract\'s type where '
        + 'one exists (lib/utils/settingsUiBootstrapKeys.ts). '
        + 'settings-ui and the widgets\' browser code (widgets/*/src/public/) are exempt: '
        + 'esbuild bundles them for the browser, so their imports are inlined. A widget\'s API '
        + 'code (the rest of widgets/*/src/) is compiled by the root tsc and ships like lib/, '
        + 'so it is covered.',
      severity: 'error',
      from: {
        path: '^(app\\.ts|api\\.ts|lib/|setup/|flowCards/|drivers/|packages/shared-domain/src/'
          + '|widgets/[^/]+/src/(?!public/))',
      },
      to: { path: '^packages/contracts/' },
    },
    {
      name: 'no-settings-ui-api-barrel',
      comment: 'packages/contracts/src/settingsUiApi.ts is a closed barrel: its contracts live in '
        + 'packages/contracts/src/settingsUi/<theme>.ts or with their domain contract, and every '
        + 'import site names the owning module. The barrel stays only so branches written against '
        + 'it still compile; import from the owning module instead. HONESTY CAVEAT: this cruise is '
        + 'post-compilation, so it sees value imports (the path constants) and not `import type`; '
        + 'review catches a type-only import of the barrel.',
      severity: 'error',
      from: {},
      to: { path: '^packages/contracts/src/settingsUiApi\\.ts$' },
    },
    {
      name: 'shared-packages-no-runtime',
      comment: 'Shared packages must remain browser-safe and runtime-agnostic. '
        + '@pels/planner-types holds the planner I/O contracts (PlanInputDevice) '
        + 'below the domain peer layer so producer modules outside lib/plan (the '
        + 'smart-task controller in lib/objectives) can import them downward as '
        + 'their CONCEPTUAL/value-graph home. NB: this rule only enforces the '
        + 'planner-types -> runtime VALUE-import ban (real, post-compilation). It '
        + 'does NOT, by itself, prevent an objectives -> lib/plan peer inversion: '
        + 'that import is type-only and so invisible to this post-compilation '
        + 'cruise (see the no-plan-to-smarttasks caveat below). The relocation\'s '
        + 'load-bearing payoff for the finish line is the manual grep audit '
        + '(objectives imports @pels/planner-types, never lib/plan), not cruiser '
        + 'green. planner-types must depend only on sibling shared packages '
        + '(e.g. @pels/contracts), never on the app runtime.',
      severity: 'error',
      from: { path: '^packages/(contracts|shared-domain|planner-types)/src/' },
      to: { path: '^(app\\.ts|api\\.ts|flowCards/|drivers/|lib/)' },
    },
    {
      name: 'no-utils-to-device-power-plan',
      comment: 'lib/utils may not value-import lib/device, lib/power or lib/plan. Like the '
        + 'sibling rules, this cruise does not see type-only imports, so the last such edge '
        + '(appTypeGuards importing the PowerTrackerState type) was only ever held by review; '
        + 'it went when the power-tracker guards moved to lib/power.',
      severity: 'error',
      from: { path: '^lib/utils/' },
      to: { path: '^lib/(device|power|plan)/' },
    },
    // ---- Peer DAG: explicit inversions forbidden ----------------------------
    // The domain peers form a (mostly) top-down DAG:
    //   plan > {power, dailyBudget, price, observer}
    //   executor > {observer, power, planContract}
    //   dailyBudget > {power, price}
    //   device > power (whole-home capacity gating, tracker types)
    //   objectives > power (power tracker types; power imports no objectives module)
    //
    // The rules below forbid edges in the OPPOSITE direction. They are the
    // gate for lib/app dissolution: every wiring helper that today lives in
    // lib/app/ is a candidate to push into a peer; any push that creates one
    // of these forbidden edges identifies the file as cross-peer wiring
    // residue (must stay in app.ts or a successor wiring layer).
    //
    // lib/power/ mandate: WHOLE-HOME power only. Sample collection from
    // Homey, hourly/daily bucket retention, capacity threshold gating, and
    // household energy accounting (including the per-device kWh rollup that
    // feeds the whole-home view). Per-device instantaneous power estimation
    // belongs with the device layer (lib/device/devicePowerEstimate.ts);
    // per-device calibration storage belongs with the device layer too.
    {
      name: 'no-power-to-peer-except-objectives',
      comment: 'Power is a producer and imports no peer domain. lib/objectives is not listed, but power imports '
        + 'nothing from it; the edge runs one way, objectives -> power. All other peer edges forbidden.',
      severity: 'error',
      from: { path: '^lib/power/' },
      to: { path: '^lib/(battery|device|plan|price|dailyBudget|observer|executor|weather|home|thermostat|diagnostics)/' },
    },
    {
      name: 'no-device-to-peer-except-power',
      comment: 'Device is an SDK adapter; device may consume power (whole-home capacity/tracker types), nothing else. All other peer edges forbidden.',
      severity: 'error',
      from: { path: '^lib/device/' },
      to: { path: '^lib/(tariff|battery|plan|price|dailyBudget|objectives|observer|executor|weather|home|thermostat)/' },
    },
    {
      name: 'no-observer-to-peer',
      comment: 'Observer is a leaf module; consumed by plan/executor, must not consume any other peer.',
      severity: 'error',
      from: { path: '^lib/observer/' },
      to: { path: '^lib/(tariff|battery|device|power|plan|price|dailyBudget|objectives|executor|weather|home|thermostat)/' },
    },
    {
      name: 'no-actuator-to-peer',
      comment: 'Actuator is the single write seam: it maps channel-blind DeviceCommands onto '
        + 'an injected transport write surface (transport stays the sole SDK owner). It is a pure '
        + 'leaf — it must not import any peer (device/transport included; the write surface is '
        + 'injected as a local interface, never imported). See '
        + 'notes/state-management/actuator-write-seam.md.',
      severity: 'error',
      from: { path: '^lib/actuator/' },
      to: { path: '^lib/(tariff|battery|device|power|plan|price|dailyBudget|objectives|observer|executor|weather|home|thermostat)/' },
    },
    {
      name: 'no-actuator-bypass',
      comment:
        'PR1b-final close-out: the actuator is now the SOLE device write path — every executor '
        + 'write site (binary / target / step) routes through the injected `Actuator.apply` '
        + 'interface. lib/plan/** and lib/executor/** RECEIVE an `Actuator` (injected via deps); they '
        + 'must NOT reach into the actuator package to build or wire their own write path — i.e. no '
        + 'value import from lib/actuator/** (notably `createDeviceActuator`, which only setup/** may '
        + 'call — see setup/appInit/buildDeviceActuator.ts). The legitimate edge is '
        + '`import type { Actuator }`, which is erased and thus invisible to this cruise, so it stays '
        + 'allowed automatically. This complements the device-boundary rules (no-plan-to-device, '
        + 'no-executor-to-device-internals) by closing the actuator-side bypass. HONESTY CAVEAT: '
        + 'tsPreCompilationDeps is unset, so this catches only VALUE imports (e.g. `createDeviceActuator`); '
        + 'the type-only `ActuatorTransport`/`DeviceCommand`/`Actuator` edges are erased. And no import '
        + 'rule can forbid a raw `.setCapability()` CALL — that half is enforced STRUCTURALLY: the '
        + 'executor holds no transport view at all (stage 5 of the snapshot decomposition: it reads '
        + 'descriptors and the observer projection through `ExecutorDeviceReadDeps`), '
        + 'so the only write path it has is the injected `Actuator`. See '
        + 'notes/state-management/actuator-write-seam.md.',
      severity: 'error',
      from: { path: '^lib/(plan|executor)/' },
      to: { path: '^lib/actuator/' },
    },
    {
      name: 'no-battery-to-peer',
      comment: 'lib/battery owns home-battery control policy: the per-battery opt-out, the durable claim '
        + 'record and the hand-back. It is a leaf domain: the write seam (the injected actuator), the '
        + 'observer record and the settings store all arrive as ports from setup wiring, so it imports '
        + 'only lib/ports, lib/utils, lib/logging, the shared packages and the neutral storage-setpoint '
        + 'contract (lib/planContract/storageDecision: when a setpoint is reached, the same request).',
      severity: 'error',
      from: { path: '^lib/battery/' },
      to: { path: '^lib/', pathNot: '^lib/((battery|ports|utils|logging)/|planContract/storageDecision\\.ts$)' },
    },
    {
      name: 'no-loadForecast-to-peer',
      comment: 'lib/loadForecast owns the hourly managed-load forecast (notes/managed-load-forecast.md). '
        + 'It reads every other domain through ports wired in setup, so it imports only lib/ports, '
        + 'lib/utils, lib/logging and the shared packages.',
      severity: 'error',
      from: { path: '^lib/loadForecast/' },
      to: { path: '^lib/', pathNot: '^lib/(loadForecast|ports|utils|logging)/' },
    },
    {
      name: 'no-webPush-to-peer',
      comment: 'lib/webPush sends the web app\'s notifications (notes/web-app.md). It hears the hard-cap '
        + 'alert through the listener port lib/power declares and asks lib/home how many homes there are; '
        + 'it reaches no other domain.',
      severity: 'error',
      from: { path: '^lib/webPush/' },
      to: {
        path: '^lib/',
        pathNot: '^lib/((webPush|ports|utils|logging)/|home/(homeRegistryStore|homeConfig)\\.ts$'
          + '|power/capacityShortfallAlertDispatch\\.ts$)',
      },
    },
    {
      name: 'no-alerts-to-peer',
      comment: 'lib/alerts keeps the Alerts page\'s list (notes/web-app.md). It hears decisions other '
        + 'owners make through the listener ports they declare (the hard-cap alert lane, the meter-silence '
        + 'notice, the contest record, the smart-task ended bus) and asks lib/home whether an alert names '
        + 'its home; it reaches no other domain.',
      severity: 'error',
      from: { path: '^lib/alerts/' },
      to: {
        path: '^lib/',
        pathNot: '^lib/((alerts|ports|utils|logging)/|home/(homeRegistryStore|homeConfig)\\.ts$'
          + '|power/(capacityShortfallAlertDispatch|meterSilenceNotice|meterSilence)\\.ts$'
          + '|objectives/deferredObjectives/endedEventBus\\.ts$)',
      },
    },
    {
      name: 'no-appliance-to-peer',
      comment: 'lib/appliance owns appliance program sessions (notes/appliance-programs.md). It reads '
        + 'the device layer, the plan and prices through ports wired in setup, so it imports only '
        + 'lib/ports, lib/utils, lib/logging and the shared packages.',
      severity: 'error',
      from: { path: '^lib/appliance/' },
      to: { path: '^lib/', pathNot: '^lib/(appliance|ports|utils|logging)/' },
    },
    {
      name: 'no-peer-to-appliance',
      comment: 'Only setup constructs and ticks the appliance owner; no domain module reaches into it.',
      severity: 'error',
      from: { path: '^lib/', pathNot: '^lib/appliance/' },
      to: { path: '^lib/appliance/' },
    },
    {
      name: 'no-plan-to-battery',
      comment: 'The planner decides outcomes from planner input; it never reaches the battery control '
        + 'owner, whose claim records and hand-back are runtime state the planner must not see. When '
        + 'batteries are planned, the decision crosses as planner input and an actuator storage intent.',
      severity: 'error',
      from: { path: '^lib/plan/' },
      to: { path: '^lib/battery/' },
    },
    {
      name: 'no-tariff-to-peer',
      comment: 'The tariff catalogue owns validated public tariff data; consumers use typed reads.',
      severity: 'error',
      from: { path: '^lib/tariff/' },
      to: { path: '^lib/', pathNot: '^lib/(tariff|utils|logging|ports)/' },
    },
    {
      name: 'no-price-to-peer',
      comment: 'Price is a leaf (consumed by plan and dailyBudget); must not depend on other peers.',
      severity: 'error',
      from: { path: '^lib/price/' },
      to: { path: '^lib/(tariff|battery|device|power|plan|dailyBudget|objectives|observer|executor|weather|home|thermostat)/' },
    },
    {
      name: 'no-objectives-to-peer-except-power',
      comment: 'Objectives is leafward; it may consume power (tracker types), one way. Home is allowed too: '
        + 'it is a pure leaf (no-home-to-peer), so the edge cannot close a cycle, and the smart-task '
        + 'Main-home scope rules belong with smart tasks, reading the membership port. All other peer '
        + 'edges forbidden.',
      severity: 'error',
      from: { path: '^lib/objectives/' },
      to: { path: '^lib/(tariff|battery|device|plan|price|dailyBudget|observer|executor|weather|thermostat)/' },
    },
    {
      name: 'no-weather-to-peer',
      comment: 'Weather is a leaf collector fed flat getters from setup wiring; it must not '
        + 'import any peer domain (notably lib/power — kWh totals arrive via injected getters).',
      severity: 'error',
      from: { path: '^lib/weather/' },
      to: { path: '^lib/(tariff|battery|device|power|plan|price|dailyBudget|objectives|observer|executor|actuator|home|thermostat)/' },
    },
    {
      name: 'no-dailyBudget-to-peer',
      comment: 'DailyBudget is consumed by plan; may consume power and price, must not depend on any other peer.',
      severity: 'error',
      from: { path: '^lib/dailyBudget/' },
      to: { path: '^lib/(tariff|battery|plan|device|objectives|observer|executor|weather|home|thermostat)/' },
    },
    {
      name: 'no-home-to-peer',
      comment: 'Home is a pure leaf domain (multi-home config + membership resolution; dormant '
        + 'until the R4 wiring PR): zone tree, sub-home configs, and pins arrive as plain typed '
        + 'data from the caller, so it must not import any other domain peer.',
      severity: 'error',
      from: { path: '^lib/home/' },
      to: { path: '^lib/(tariff|battery|device|power|plan|price|dailyBudget|objectives|observer|executor|actuator|weather|solar|thermostat)/' },
    },
    {
      name: 'no-store-to-peer',
      comment: 'lib/store owns the userdata SQLite file and nothing else: a repository for a data '
        + 'family lives beside its domain (lib/power/trackerStore.ts) and takes the open database. '
        + 'The store must not import any domain peer, or every peer would be coupled through it. '
        + 'Value imports only (`import type` edges are INVISIBLE without tsPreCompilationDeps); a '
        + 'type-only edge is the same coupling and is caught in review.',
      severity: 'error',
      from: { path: '^lib/store/' },
      to: { path: '^lib/(tariff|battery|device|power|plan|price|dailyBudget|objectives|observer|executor|actuator|weather|solar|home|app|diagnostics|flowApi|thermostat)/' },
    },
    {
      name: 'no-sqlite-outside-store',
      comment: 'node:sqlite is opened in exactly one place. A repository takes the UserdataDatabase '
        + '(and its PreparedStatement type) from lib/store; nothing else names the builtin.',
      severity: 'error',
      from: { pathNot: '^lib/store/' },
      to: { path: '^(node:)?sqlite$', dependencyTypes: ['core'] },
    },
    // Existing inversions to track but not yet break — clean-up targets.
    {
      name: 'no-plan-to-smarttasks',
      comment:
        'DEFINITION-OF-DONE for the smart-task controller extraction (see '
        + 'notes/state-management/deferred-objective-lifecycle-carveout.md), now ENFORCED: the planner '
        + 'knows nothing about smart tasks. lib/plan/** must not import the deferred-objective '
        + '(smart-task) subsystem at lib/objectives/deferredObjectives/. The input-decoration '
        + 'appliers + objective eval moved onto the DeferredObjectiveDecorationController in PR-D2; '
        + 'lib/plan now consumes only the flat DeferredDecorationBundle (@pels/planner-types) through '
        + 'the injected `decorateDeferredObjectives` seam, constructed in the app-wiring layer '
        + '(setup/appInit/createPlanEngine.ts). CAVEAT (still true): this config runs post-compilation '
        + '(tsPreCompilationDeps unset), so `import type` edges are INVISIBLE — this rule counts only '
        + 'VALUE imports. The type-edge gap is now closed by an enforced grep guard '
        + '(`npm run arch:grep` → scripts/check-plan-objectives-edge.mjs), wired into ci:checks and '
        + 'the CI checks job, which fails on ANY lib/plan -> objectives from-specifier (value OR type). '
        + 'tsPreCompilationDeps was deliberately NOT flipped (it surfaces ~18 pre-existing type-only '
        + 'no-circular violations and doubles the cruised graph). Run `npm run arch:grep` '
        + 'before adding any lib/plan import that the cruiser might wave through as type-only.',
      severity: 'error',
      from: { path: '^lib/plan/' },
      to: { path: '^lib/objectives/deferredObjectives/' },
    },
    {
      name: 'no-plan-to-device',
      comment: 'Plan must not import the concrete DeviceTransport class or device internals; its observed reads come from the observer projection (stage 5 of the snapshot decomposition, notes/state-management/snapshot-decomposition.md — the DeviceObservation read interface that used to sit here is gone). Allowed exceptions: the deviceActionProjection producer seam (chunk 1 of the planner-detype refactor — pure resolvers physically owned by the device layer, consumed by plan-side shims), and the deviceResidualKw producer seam (chunk 3).',
      severity: 'error',
      from: { path: '^lib/plan/' },
      to: {
        path: '^lib/device/',
        pathNot: '^lib/device/(deviceActionProjection|deviceResidualKw)\\.ts$',
      },
    },
    {
      name: 'no-plan-to-executor',
      comment: 'The planner decides desired state from its own inputs; it must not reach into the '
        + 'executor for drift, convergence, or actuation concepts. Converging observed onto desired '
        + 'is the executor\'s charter (lib/AGENTS.md § Layer boundaries), and a planner that consults '
        + 'a drift predicate is one step from re-asserting a stale plan instead of re-deciding — the '
        + 'shape that caused the 2026-08-05 hard-cap breach (inc_26449fb9). Replaces the former '
        + 'todo-tighten-plan-executor-boundary warning, whose stated goal this is. Setup composes '
        + 'planner and executor; lib/plan consumes only neutral contracts from lib/planContract. '
        + 'The source AST guard behind npm run arch:grep also catches type-only and dynamic imports '
        + 'before compilation erases them.',
      severity: 'error',
      from: { path: '^lib/plan/' },
      to: { path: '^lib/executor/' },
    },
    {
      name: 'no-device-action-projection-to-plan',
      comment: 'The deviceActionProjection producer seam must stay pure: no transitive imports from lib/plan/**. This is the layering invariant that lets plan-side shims re-export the moved helpers without creating a producer<->consumer cycle (chunk 1 of the planner-detype refactor).',
      severity: 'error',
      from: { path: '^lib/device/deviceActionProjection\\.ts$' },
      to: { path: '^lib/plan/' },
    },
    {
      name: 'no-device-residual-kw-to-plan',
      comment: 'The deviceResidualKw producer seam must stay pure: no transitive imports from lib/plan/** or lib/observer/**. Mirrors the deviceActionProjection invariant for chunk 3 of the planner-detype refactor.',
      severity: 'error',
      from: { path: '^lib/device/deviceResidualKw\\.ts$' },
      to: { path: '^lib/(plan|observer)/' },
    },
    {
      name: 'no-executor-to-plan',
      comment:
        'The planner emits ExecutionPlan through lib/planContract; execution owns convergence and '
        + 'command lifecycle. No executor import may reach planner decisions or planner state. '
        + 'This rule covers compiled value edges; scripts/check-executor-plan-edge.mjs also '
        + 'rejects type-only, re-export and dynamic source imports.',
      severity: 'error',
      from: { path: '^lib/executor/' },
      to: { path: '^lib/plan/' },
    },
    {
      name: 'no-plancontract-to-layers',
      comment:
        'Neutral decision contracts must not import their runtime consumers. The source guard '
        + 'behind executor:plan-edge covers type-only imports too, restricts local contract '
        + 'dependencies to neutral contract/shared packages and logging/utils, and rejects Homey '
        + 'SDK imports. These are direct-import checks; they do not traverse allowed utilities.',
      severity: 'error',
      from: { path: '^lib/planContract/' },
      // Every peer, by exclusion rather than enumeration. An enumerated list was
      // the first draft and it silently omitted lib/app — the legacy wiring
      // layer, and the worst edge on the list — along with lib/diagnostics and
      // lib/flowApi, which are CONSUMERS of this contract. planContract itself
      // and the shared-utility tier (logging/utils) are the deliberate carve-outs.
      to: { path: '^lib/', pathNot: '^lib/(planContract|logging|utils)/' },
    },
    {
      name: 'no-executor-to-device-internals',
      comment: 'Executor imports nothing from lib/device: it reads devices through the two owner reads it is wired with (transport descriptors + the observer projection, `lib/executor/executorDeviceRead.ts`) and writes through the injected Actuator. Stage 5 of the snapshot decomposition (notes/state-management/snapshot-decomposition.md) removed the last allowed edge, the DeviceObservation read interface. PR #2 of the observer/transport split moved synthetic-capability IDs and SteppedLoadStepRequest types into packages/shared-domain/src/ (where they survive the Homey .homeybuild prune), so no synthetic-capability exception is needed either.',
      severity: 'error',
      from: { path: '^lib/executor/' },
      to: { path: '^lib/device/' },
    },
  ],
  options: {
    tsConfig: {
      fileName: 'tsconfig.json',
    },
    doNotFollow: {
      path: '^node_modules',
    },
    exclude: '(^node_modules/|^\\.claude/|^\\.homeybuild/|^coverage/|^output/|^playwright-report/|^test-results/|^packages/settings-ui/dist/)',
    combinedDependencies: true,
    enhancedResolveOptions: {
      extensions: ['.ts', '.js', '.json'],
    },
  },
};
