import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import nodePlugin from 'eslint-plugin-n';
import functional from 'eslint-plugin-functional';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';
import noUnsanitized from 'eslint-plugin-no-unsanitized';
import importX from 'eslint-plugin-import-x';
import globals from 'globals';

const sharedTypeScriptRules = {
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-unsafe-assignment': 'warn',
  '@typescript-eslint/no-unsafe-member-access': 'warn',
  '@typescript-eslint/no-unsafe-call': 'warn',
  '@typescript-eslint/consistent-type-definitions': ['warn', 'type'],
  '@typescript-eslint/no-restricted-types': ['warn'],
  '@typescript-eslint/no-unused-vars': ['error', {
    argsIgnorePattern: '^_',
    varsIgnorePattern: '^_',
    caughtErrorsIgnorePattern: '^_',
  }],
  '@typescript-eslint/explicit-function-return-type': 'off',
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  '@typescript-eslint/no-require-imports': 'off',
};

const sharedGeneralRules = {
  'no-console': 'off',
  'no-trailing-spaces': 'error',
  'max-len': ['warn', { code: 120 }],
  'max-lines': ['warn', { max: 500, skipBlankLines: true, skipComments: true }],
  'max-lines-per-function': ['warn', { max: 120, skipBlankLines: true, skipComments: true }],
  'max-depth': ['warn', 4],
  'max-nested-callbacks': ['warn', 3],
  // 7, not 5. At 5 the cheapest way past a sixth argument was to wrap the
  // arguments in an object, and the rule cannot tell six honest parameters from
  // a 48-field god-object — so it manufactured the latter to prevent the former
  // (`AppContext` reached 91 fields). Bags as parameters are now banned outright
  // by `scripts/check-param-bundles.mjs`; this limit leaves room for an honest
  // signature, and anything past it should be a domain object with a name.
  'max-params': ['warn', 7],
  'max-statements': ['warn', 30],
  'max-classes-per-file': ['warn', 1],
  'complexity': ['warn', 15],
  'comma-dangle': ['error', 'always-multiline'],
  'operator-linebreak': ['error', 'before'],
  'no-else-return': 'warn',
  'no-implicit-coercion': 'warn',
  'no-multi-assign': 'warn',
  'no-nested-ternary': 'warn',
  'no-param-reassign': ['warn', { props: true }],
  'prefer-const': 'warn',
  'consistent-return': 'warn',
};

const sharedSonarRules = {
  'sonarjs/cognitive-complexity': ['warn', 15],
  'sonarjs/no-duplicated-branches': 'warn',
  'sonarjs/no-identical-functions': 'warn',
  'sonarjs/no-inverted-boolean-check': 'warn',
  'sonarjs/no-redundant-boolean': 'warn',
  'sonarjs/no-small-switch': 'warn',
};

const nodeTypeScriptRules = {
  ...sharedTypeScriptRules,
  ...sharedGeneralRules,
  ...sharedSonarRules,
  'functional/immutable-data': ['warn', {
    ignoreClasses: true,
    ignoreMapsAndSets: true,
  }],
  'n/no-unsupported-features/node-builtins': ['error', {
    version: '>=18.0.0',
    ignores: ['fetch'],
  }],
  'n/no-unsupported-features/es-syntax': ['error', { version: '>=18.0.0', ignores: ['modules'] }],
};

// Both test blocks below relax a lot of production rules, but not this one. `@ts-ignore`
// succeeds even when there is nothing to suppress, so it never tells you it has gone stale — 24
// dead ones accumulated in settings.test.ts that way, invisible until the mock they guarded was
// finally typed. `@ts-expect-error` raises TS2578 the moment it stops being needed, which is the
// property we actually want from a suppression, so it stays allowed unconditionally.
const testTsCommentRule = ['error', {
  'ts-ignore': true,
  'ts-nocheck': true,
  'ts-expect-error': false,
}];

const browserTypeScriptRules = {
  ...sharedTypeScriptRules,
  ...sharedGeneralRules,
  ...sharedSonarRules,
  'functional/immutable-data': 'off',
  'n/no-unsupported-features/node-builtins': 'off',
  'n/no-unsupported-features/es-syntax': 'off',
};

// The ONLY lib/** files allowed to reference the `homey` package — and only as
// a TYPE. These type the raw injected SDK instance as `Homey.App`: the
// device-boundary leaf (the sole place that talks to the SDK) plus the
// AppContext injection seam. Every other lib/** module depends on the SDK-free
// ports in lib/ports/homeyRuntime instead.
const HOMEY_LEAF_ALLOWLIST = [
  'lib/app/appContext.ts',                   // AppContext type — the injection seam (AGENTS.md: long-term inhabitant)
  'lib/device/deviceTransport.ts',           // the SDK transport leaf
  'lib/device/transport/deviceHomeySdk.ts',  // REST client and realtime socket lifecycle
  'lib/device/liveFeed.ts',                  // local Web API socket.io subscription
  'lib/device/transport/managerHomeyApi.ts', // local HTTP API client
];

// Dynamic `import('homey')` is a runtime value-load, so it bypasses the
// `no-restricted-imports` paths gate (which only sees static import/import type).
// `require('homey')` is sealed separately by turning `no-require-imports` on for
// lib/**. Hot-path dirs already set `no-restricted-syntax` (perf selectors), and
// flat config REPLACES rather than merges, so this selector is added INTO the
// perf block there and applied via a sibling block to the remaining lib dirs.
// `packages/shared-domain` and `packages/settings-ui` are bundled into the
// settings WebView by esbuild with `--target=es2020`, and esbuild does not
// polyfill runtime methods -- it emits them unchanged. So an ES2022 array
// method compiles, bundles, passes every test in Node, and then throws on a
// WebView that predates it. `Array.prototype.at` reached shared-domain once
// this way; this is the gate that stops it happening again.
const ES2020_RUNTIME_BAN = {
  selector: "CallExpression[callee.property.name='at'][arguments.length=1]",
  message: 'Array#at is ES2022; the settings bundle targets es2020. Use `xs[xs.length - 1]`.',
};

const HOMEY_DYNAMIC_IMPORT_BAN = {
  selector: "ImportExpression[source.value='homey']",
  message: 'Do not dynamic-import the Homey SDK in lib/** — depend on lib/ports/homeyRuntime '
    + '(the device-boundary leaf type-imports `Homey.App`; nobody value-loads the SDK).',
};
const HOMEY_HOT_PATH_DIRS = [
  'lib/device/**/*.ts',
  'lib/plan/**/*.ts',
  'lib/dailyBudget/**/*.ts',
  'lib/objectives/**/*.ts',
  'lib/power/**/*.ts',
];

// The consumer-side `homey` ban (no allowTypeImports), shared so the snapshot
// consumer block below can re-declare no-restricted-imports without dropping the
// homey enforcement (flat config replaces, not merges, a rule for overlapping files).
// packages/contracts is DELETED from the packaged app by
// scripts/sanitize-homey-build.mjs (types-only at runtime): a VALUE import
// from shipped runtime code crash-loops the app at boot with MODULE_NOT_FOUND
// (prod outage 2026-06-12) and no test lane can see it, because vitest/tsc
// resolve from source. The dep-cruiser rule no-runtime-value-deps-on-contracts
// is the arch gate; this lint pattern is the editor-time gate. `import type`
// stays allowed (erased at compile).
const CONTRACTS_VALUE_IMPORT_FORBID_PATTERN = {
  group: ['**/packages/contracts/**', '**/contracts/src/**', '@pels/contracts', '@pels/contracts/**'],
  allowTypeImports: true,
  message: 'packages/contracts does not exist in the packaged app (sanitize deletes it): a value '
    + 'import here crashes the app at boot. Use `import type`, or put a value both sides need '
    + 'in packages/shared-domain (shared-domain/src/settings/settingsKeys.ts pattern).',
};

const HOMEY_SDK_FORBID_PATH = {
  name: 'homey',
  message: 'Outside the device-boundary leaf, lib/** must not reference the Homey SDK at all '
    + '(no value OR type import) — depend on the lib/ports/homeyRuntime ports '
    + '(SettingsPort/ClockPort/HomeyRuntime/FlowPort/ApiPort). The SDK runtime instance is '
    + 'injected from the entry points. See notes/state-management/.',
};
// `TargetDeviceSnapshot` is the raw producer-input snapshot (DeviceDescriptor &
// ObservedDeviceState) transport builds; downstream consumer layers must not
// depend on it — they consume the decomposed halves or the discriminated plan
// device. It lives among many exports in contracts/src/types.ts, so it is matched
// by `importNames` (a patterns entry), not a whole-module path.
const TARGET_SNAPSHOT_FORBID_PATTERN = {
  group: ['**/packages/contracts/src/types'],
  importNames: ['TargetDeviceSnapshot'],
  message: 'Downstream consumer layers must not import the raw producer-input `TargetDeviceSnapshot` '
    + '— depend on the decomposed halves `ObservedDeviceState` / `DeviceDescriptor` (or a Pick of them), '
    + 'or the discriminated plan device. See notes/state-management/snapshot-decomposition.md.',
};
// Consumer layers forbidden from the raw producer snapshot. Add a dir here once
// it no longer imports `TargetDeviceSnapshot` (route its reads to the halves first).
// The device transport's CLASS carries `getSnapshot()` — the raw ~58-field
// snapshot array. Stage 7 of the snapshot decomposition gave those reads one owner
// (`lib/device/deviceReads.ts`) and narrowed `AppContext.deviceManager` to
// `DeviceTransportPort`, which omits it. A consumer that imports the class instead
// of the port gets the array back with nothing failing — which is how
// `setup/appDebugHelpers.ts` kept it through the first pass of that work.
// dependency-cruiser cannot catch this (`tsPreCompilationDeps` is unset, so a
// type-only import is erased before the cruise sees it), so the ban is here, by
// import NAME, the same mechanism as the raw-snapshot ban above.
const DEVICE_TRANSPORT_CLASS_FORBID_PATTERN = {
  // Both spellings: a consumer outside lib/** reaches it as `../lib/device/deviceTransport`,
  // while a sibling inside lib/** reaches it as `../device/deviceTransport` — no `lib/`
  // segment, so the first glob alone silently matches nothing there. Same relative-path
  // trap the settings-UI snapshot ban documents above.
  group: ['**/lib/device/deviceTransport', '**/device/deviceTransport'],
  importNames: ['DeviceTransport'],
  message: 'Outside lib/device, hold `DeviceTransportPort` (same module) rather than the '
    + '`DeviceTransport` class: the class carries `getSnapshot()`, the raw snapshot array whose '
    + 'reads belong to lib/device/deviceReads.ts. app.ts is the one exception — it constructs the '
    + 'transport and builds the reads from it. See notes/state-management/snapshot-decomposition.md.',
};
const SNAPSHOT_CONSUMER_DIRS = [
  'lib/objectives/**/*.ts',
  'lib/plan/**/*.ts',
  'lib/executor/**/*.ts',
];
// Settings-UI imports contracts via a RELATIVE path (`../../../contracts/src/types.ts`),
// which has no `packages/` segment and keeps the `.ts` extension — so the runtime
// `TARGET_SNAPSHOT_FORBID_PATTERN` group above does not match it. This variant uses a
// settings-UI-shaped group glob to ban the same `TargetDeviceSnapshot` name from the
// browser/webview surface, which consumes the decomposed device read-models instead
// (ObservedDeviceState / DeviceDescriptor Picks / SettingsUiDeviceView). `DecoratedDeviceSnapshot`
// is intentionally NOT banned — it lives at the store definition (state.ts SettingsUiDeviceView)
// and the device payload ingest (getTargetDevices), the settings-UI's own producer boundary.
const SETTINGS_UI_SNAPSHOT_FORBID_PATTERN = {
  group: ['**/contracts/src/types', '**/contracts/src/types.ts'],
  importNames: ['TargetDeviceSnapshot'],
  message: 'The settings UI must not import the raw producer-input `TargetDeviceSnapshot` — depend on '
    + 'the decomposed device read-models (`ObservedDeviceState` / a `DeviceDescriptor` Pick / the '
    + '`SettingsUiDeviceView` store type, or the `SettingsUiDeviceListItem` / `SettingsUiDeviceDetailItem` '
    + 'carriers in deviceUtils.ts). See notes/state-management/snapshot-decomposition.md.',
};

// Node's web HTTP globals, which load its bundled HTTP client on first touch.
const WEB_HTTP_GLOBALS = [
  ...['fetch', 'Request', 'Response', 'Headers', 'FormData'].map((name) => ({
    name,
    message: 'Loads Node\'s bundled HTTP client into the app process. Use lib/utils/httpRequest.ts.',
  })),
  {
    name: 'WebSocket',
    message: 'Node\'s WebSocket loads its bundled HTTP client into the app process. '
      + 'The live feed\'s client is lib/device/webSocketClient.ts, installed by lib/device/socketIoWebSocket.ts.',
  },
];

// The size and complexity limits apply to the settings views (.tsx) as to every
// .ts module. These views already exceeded them when the limits reached .tsx,
// so each is held at its current worst value. Lower a ceiling when a view
// shrinks, delete the entry once it is within the limits, and never raise one.
const TSX_SIZE_CEILINGS = {
  'BudgetOverview.tsx': { lines: 1103, functionLines: 295, complexity: 43, cognitive: 29 },
  'ChargingCurrentSetup.tsx': { complexity: 47, cognitive: 20 },
  'ContinuousBatteryPlan.tsx': { complexity: 31 },
  'DeadlinePlan.tsx': { lines: 1275, functionLines: 163, complexity: 43 },
  'DeadlinePlanHistoryDetail.tsx': { lines: 1072, functionLines: 153, complexity: 29, cognitive: 18 },
  'ElectricityPricesView.tsx': { lines: 1158, functionLines: 222, complexity: 50, cognitive: 23 },
  'PlanHero.tsx': { lines: 635 },
  'PlanOverview.tsx': { complexity: 18 },
  'Schedules.tsx': { complexity: 23 },
  'SetupJourney.tsx': { complexity: 16 },
  'SupportReportView.tsx': { complexity: 23 },
  'WeatherInsight.tsx': { complexity: 45 },
  'WeatherInsightChart.tsx': { functionLines: 153 },
};

const TSX_SIZE_RULES = {
  'max-lines': sharedGeneralRules['max-lines'],
  'max-lines-per-function': sharedGeneralRules['max-lines-per-function'],
  'max-depth': sharedGeneralRules['max-depth'],
  'max-params': sharedGeneralRules['max-params'],
  'max-statements': sharedGeneralRules['max-statements'],
  'complexity': sharedGeneralRules.complexity,
  'sonarjs/cognitive-complexity': sharedSonarRules['sonarjs/cognitive-complexity'],
};

const tsxSizeCeilingBlocks = Object.entries(TSX_SIZE_CEILINGS).map(([file, ceiling]) => ({
  files: [`packages/settings-ui/src/ui/views/${file}`],
  rules: {
    ...(ceiling.lines ? { 'max-lines': ['warn', { max: ceiling.lines, skipBlankLines: true, skipComments: true }] } : {}),
    ...(ceiling.functionLines
      ? { 'max-lines-per-function': ['warn', { max: ceiling.functionLines, skipBlankLines: true, skipComments: true }] }
      : {}),
    ...(ceiling.complexity ? { 'complexity': ['warn', ceiling.complexity] } : {}),
    ...(ceiling.cognitive ? { 'sonarjs/cognitive-complexity': ['warn', ceiling.cognitive] } : {}),
  },
}));

const INTL_IN_APP_PROCESS_MESSAGE = 'Loads locale data into the app process. Build dates from getZonedParts '
  + 'with the labels in packages/shared-domain/src/utils/dateLabels.ts; sort with '
  + 'packages/shared-domain/src/textOrder.ts.';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: [
      'node_modules/**',
      '.claude/**',
      '.homeybuild/**',
      'coverage/**',
      'output/**',
      'playwright-report/**',
      'test-results/**',
      'blob-report/**',
      'tmp/**',
      '.playwright/**',
      '.playwright-cli/**',
      '.playwright-mcp/**',
      '.chrome-homey-profile/**',
      '.firefox-homey-profile/**',
      'docs/.vitepress/.temp/**',
      'docs/.vitepress/dist/**',
      'docs/.vitepress/cache/**',
      'packages/settings-ui/dist/**',
      'packages/settings-ui/dist-remote/**',
      'packages/settings-ui/playwright-report/**',
      'packages/settings-ui/test-results/**',
      'packages/settings-ui/blob-report/**',
      '*.js',
      'settings/*.js',
      'widgets/**/*.js',
      'test/screenshots/**',
      'packages/settings-ui/test/screenshots/**',
      'echarts-modules.d.ts',
      'lib/price/friNettleieFiles.generated.ts',
      'playwright.config.ts',
      'vitest.config*.ts',
      'vitest.config*.mts',
      'vitest-env.d.ts',
      'tmp/**',
    ],
  },
  // ESM scripts (Node.js)
  {
    files: ['**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
  },
  {
    // The widget harness mount script runs in the browser (injects a fake Homey
    // into each widget iframe), so it needs browser globals on top of node.
    files: ['tests/widget-harness/harness.mjs'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  {
    files: ['packages/settings-ui/tests/e2e/fixtures/**/*.js'],
    languageOptions: {
      ecmaVersion: 2020,
      sourceType: 'script',
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      'no-console': 'off',
    },
  },
  // CommonJS config files
  {
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['**/*.ts'],
    ignores: ['packages/**/*.ts', 'widgets/**/*.ts'],
    plugins: {
      functional,
      n: nodePlugin,
      sonarjs,
      unicorn,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
      parserOptions: {
        project: './tsconfig.json',
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'warn',
    },
    rules: nodeTypeScriptRules,
  },
  {
    // A widget's app-process code: its node entries, and the shared `/log`
    // handler they import.
    files: ['widgets/*/src/**/*.ts', 'widgets/_shared/widgetClientLogApi.ts'],
    ignores: ['widgets/*/src/public/**/*.ts'],
    plugins: {
      functional,
      n: nodePlugin,
      sonarjs,
      unicorn,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
      parserOptions: {
        project: './tsconfig.widgets.json',
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'warn',
    },
    rules: nodeTypeScriptRules,
  },
  {
    files: ['docs/.vitepress/**/*.ts', 'docs/.vitepress/**/*.mts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
      parserOptions: {
        project: false,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      'no-console': 'off',
      'max-len': ['warn', { code: 120 }],
    },
  },
  // Runtime hot paths - stricter perf-oriented iteration rules
  {
    files: ['lib/device/**/*.ts', 'lib/plan/**/*.ts', 'lib/dailyBudget/**/*.ts', 'lib/objectives/**/*.ts', 'lib/power/**/*.ts'],
    rules: {
      'unicorn/no-for-each': 'error',
      // Tighten to { allowSimpleOperations: false } once the remaining reducers are migrated;
      // simple operations are allowed only because those callers still exist.
      'unicorn/no-array-reduce': ['error', { allowSimpleOperations: true }],
      'no-restricted-syntax': [
        'error',
        {
          selector: ':matches(ForStatement,ForInStatement,ForOfStatement,WhileStatement,DoWhileStatement) CallExpression[callee.object.name="Array"][callee.property.name="from"]',
          message: 'Avoid Array.from allocations inside loops.',
        },
        {
          selector: ':matches(ForStatement,ForInStatement,ForOfStatement,WhileStatement,DoWhileStatement) SpreadElement',
          message: 'Avoid spread allocations inside loops.',
        },
        // SDK-leaf gate: dynamic `import('homey')` (hot-path dirs). The rest of
        // lib/** gets this via the sibling block below the leaf rules.
        HOMEY_DYNAMIC_IMPORT_BAN,
      ],
    },
  },
  // Keep the Homey SDK at the leaf. The runtime SDK object (`homey.settings` /
  // `clock` / `api` / `flow`) is dependency-injected from the entry points
  // (app.ts and drivers/** subclass `Homey.App`/`Homey.Driver` and thread the
  // instance down); the domain depends on the SDK-free ports in
  // lib/ports/homeyRuntime instead. So `lib/**` must not reference the `homey`
  // package AT ALL — value or type — except the device-boundary leaf and the
  // appContext injection seam (HOMEY_LEAF_ALLOWLIST), the only places that
  // legitimately type the raw injected instance. `homey` is a types-only package
  // (@types/homey → homey-apps-sdk-v3-types), so dependency-cruiser (which runs
  // post-compilation, where the edges are erased) can't police this — the
  // source-level lint rule is the only honest gate. Three forms are sealed:
  // static import/import type (no-restricted-imports below), `require('homey')`
  // (no-require-imports), and dynamic `import('homey')` (no-restricted-syntax).
  {
    files: ['lib/**/*.ts'],
    ignores: [...HOMEY_LEAF_ALLOWLIST, ...SNAPSHOT_CONSUMER_DIRS],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        paths: [HOMEY_SDK_FORBID_PATH],
        patterns: [CONTRACTS_VALUE_IMPORT_FORBID_PATTERN, DEVICE_TRANSPORT_CLASS_FORBID_PATTERN],
      }],
      '@typescript-eslint/no-require-imports': 'error',
    },
  },
  // Downstream consumer layers: the homey ban above PLUS the raw-snapshot ban.
  // Re-declares no-restricted-imports (flat config replaces it for these files)
  // so both restrictions apply; no-restricted-syntax (perf + homey dynamic-import)
  // still comes from the hot-paths block, which these dirs are also in.
  {
    files: SNAPSHOT_CONSUMER_DIRS,
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        paths: [HOMEY_SDK_FORBID_PATH],
        patterns: [
          TARGET_SNAPSHOT_FORBID_PATTERN,
          CONTRACTS_VALUE_IMPORT_FORBID_PATTERN,
          DEVICE_TRANSPORT_CLASS_FORBID_PATTERN,
        ],
      }],
      '@typescript-eslint/no-require-imports': 'error',
    },
  },
  // The device-boundary leaf + the appContext injection seam: the only lib/**
  // files that may reference `homey`, and only as a TYPE (`import type Homey` to
  // annotate the injected instance as `Homey.App`). A value import is still
  // forbidden — the runtime instance is injected, never imported.
  {
    files: HOMEY_LEAF_ALLOWLIST,
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        paths: [{
          name: 'homey',
          allowTypeImports: true,
          message: 'Even the SDK-boundary leaf must not VALUE-import `homey` — the runtime instance is '
            + 'injected from the entry points (app.ts/drivers). `import type Homey` is allowed here only.',
        }],
        patterns: [CONTRACTS_VALUE_IMPORT_FORBID_PATTERN],
      }],
      '@typescript-eslint/no-require-imports': 'error',
    },
  },
  // `lib/device` owns the transport, so it keeps the class the two blocks above
  // ban elsewhere. Everything else those blocks apply is restated, because flat
  // config REPLACES `no-restricted-imports`. The SDK leaves are excluded: the
  // HOMEY_LEAF_ALLOWLIST block above grants them a narrower homey allowance that
  // this would otherwise clobber.
  {
    files: ['lib/device/**/*.ts'],
    ignores: HOMEY_LEAF_ALLOWLIST,
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        paths: [HOMEY_SDK_FORBID_PATH],
        patterns: [CONTRACTS_VALUE_IMPORT_FORBID_PATTERN],
      }],
      '@typescript-eslint/no-require-imports': 'error',
    },
  },
  // Dynamic-import seal for the non-hot-path lib dirs (the hot-path dirs get
  // HOMEY_DYNAMIC_IMPORT_BAN via the perf block's no-restricted-syntax above;
  // flat config replaces this rule, so it can't be set in one lib-wide block
  // without clobbering the perf selectors).
  {
    files: ['lib/**/*.ts'],
    ignores: HOMEY_HOT_PATH_DIRS,
    rules: {
      'no-restricted-syntax': ['error', HOMEY_DYNAMIC_IMPORT_BAN],
    },
  },
  // Shipped runtime surfaces outside lib/**: same contracts value-import seal.
  // (settings-ui and widgets/** are exempt — esbuild bundles them, inlining
  // contracts; lib/** gets the pattern via the blocks above.)
  {
    files: ['app.ts', 'api.ts', 'setup/**/*.ts', 'flowCards/**/*.ts', 'drivers/**/*.ts', 'packages/shared-domain/src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [CONTRACTS_VALUE_IMPORT_FORBID_PATTERN, DEVICE_TRANSPORT_CLASS_FORBID_PATTERN],
      }],
    },
  },
  // The app process must not load the runtime's collation and locale data: the
  // first locale-aware string or date call (any `Intl` use, `toLocale*`) keeps
  // it resident for the life of the app. Type positions such as
  // `Intl.DateTimeFormatOptions` are not reported. Likewise Node's web HTTP
  // globals: the first touch loads Node's bundled HTTP client, several MB that
  // stay resident. The settings UI runs in the browser, where neither cost
  // applies.
  {
    files: [
      'app.ts', 'api.ts', 'lib/**/*.ts', 'setup/**/*.ts', 'flowCards/**/*.ts', 'drivers/**/*.ts',
      'packages/shared-domain/src/**/*.ts', 'packages/contracts/src/**/*.ts', 'widgets/*/src/**/*.ts',
    ],
    ignores: ['**/*.test.ts', 'widgets/*/src/public/**/*.ts'],
    rules: {
      'no-restricted-properties': ['error',
        ...['localeCompare', 'toLocaleLowerCase', 'toLocaleUpperCase'].map((property) => ({
          property,
          message: 'Loads locale data into the app process. Use the comparators in '
            + 'packages/shared-domain/src/textOrder.ts, or toLowerCase()/toUpperCase().',
        })),
        ...['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'].map((property) => ({
          property,
          message: INTL_IN_APP_PROCESS_MESSAGE,
        })),
      ],
      'no-restricted-globals': ['error', {
        checkGlobalObject: true,
        globalObjects: ['global'],
        globals: [{ name: 'Intl', message: INTL_IN_APP_PROCESS_MESSAGE }, ...WEB_HTTP_GLOBALS],
      }],
    },
  },
  // The two files that legitimately hold the transport CLASS: the composition
  // root, which builds the reads from it, and the wiring that `new`s it. They
  // keep the contracts seal; they drop the class ban. Declared after the block
  // above because flat config REPLACES `no-restricted-imports` rather than
  // merging it — which is also why the class ban could not be its own block.
  {
    files: ['app.ts', 'setup/appInit/wireDeviceTransport.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [CONTRACTS_VALUE_IMPORT_FORBID_PATTERN],
      }],
    },
  },
  // Test files - relaxed rules
  {
    files: ['test/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.vitest,
      },
      parserOptions: {
        project: false,
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'warn',
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/ban-ts-comment': testTsCommentRule,
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unused-vars': 'warn',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      'n/no-missing-import': 'off',
      'n/no-unpublished-import': 'off',
      'n/no-unsupported-features/es-syntax': 'off',
      'complexity': 'off',
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      // `describe > describe > it > callback` is the shape of a table-driven
      // vitest spec, so depth 4 is the norm rather than a smell. Off for the
      // same reason as the other complexity metrics above.
      'max-nested-callbacks': 'off',
      'max-statements': 'off',
      'functional/immutable-data': 'off',
      'sonarjs/cognitive-complexity': 'off',
      'sonarjs/no-identical-functions': 'off',
      'sonarjs/no-duplicated-branches': 'off',
      'max-len': 'off',
      'max-classes-per-file': 'off',
    },
  },
  // Settings UI files - browser environment
  {
    files: ['packages/settings-ui/src/**/*.ts', 'packages/contracts/src/**/*.ts', 'packages/shared-domain/src/**/*.ts'],
    plugins: {
      functional,
      n: nodePlugin,
      sonarjs,
      unicorn,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: {
        project: './packages/settings-ui/tsconfig.json',
      },
    },
    rules: {
      ...browserTypeScriptRules,
      'no-restricted-syntax': ['error', ES2020_RUNTIME_BAN],
    },
  },
  {
    // Guard the settings UI against HTML-injection sinks (`innerHTML`, `outerHTML`,
    // `insertAdjacentHTML`, `document.write`, …). Constant strings are allowed by the
    // plugin; only dynamic/computed assignments are flagged. This also reinforces the
    // imperative→JSX migration (the canonical components don't build markup as strings).
    files: ['packages/settings-ui/src/**/*.ts', 'packages/settings-ui/src/**/*.tsx'],
    plugins: { 'no-unsanitized': noUnsanitized },
    rules: {
      'no-unsanitized/property': 'error',
      'no-unsanitized/method': 'error',
    },
  },
  {
    // The redesigned views render exclusively through Preact JSX (views/AGENTS.md).
    // Forbid imperative DOM *construction/mutation* so that policy is enforced, not
    // just documented — locking in the JSX surface and preventing regressions to the
    // old createElement builders. DOM *reads* (e.g. querySelector for layout
    // measurement) and the sanctioned `useRef`/`useLayoutEffect` Material-Web property
    // interop set JS properties, not DOM structure, so they are unaffected.
    files: ['packages/settings-ui/src/ui/views/**/*.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: "CallExpression[callee.object.name='document'][callee.property.name=/^createElement(NS)?$/]", message: 'No imperative DOM in views — render via Preact JSX.' },
        { selector: "CallExpression[callee.property.name=/^(appendChild|insertBefore|replaceChild|removeChild|prepend|replaceChildren)$/]", message: 'No imperative DOM mutation in views — render via Preact JSX.' },
        { selector: "AssignmentExpression[left.property.name=/^(innerHTML|outerHTML)$/]", message: 'No innerHTML in views — render via Preact JSX.' },
        // Homey injects a host stylesheet (`_base.css`) into the app settings
        // iframe whose "legacy button" rule
        // `button:not(.hy-nostyle):not([class*='homey-button']):not([class*='hy-button'])`
        // (specificity (0,3,1), loaded after our sheet) forces light-grey
        // `#e7e7e7` chrome onto any native <button> lacking an opt-out class —
        // invisible in light theme, a glaring light rectangle in our dark theme.
        // Every native <button> must carry the `hy-nostyle` class so the host
        // rule can't match it (the doubled-class specificity trick on
        // `.segmented__option` / `.pels-button` was applied per-element and was
        // forgotten on the filter chips + hero sub-line — this guard makes the
        // opt-out impossible to forget). Static class string required.
        { selector: "JSXOpeningElement[name.name='button']:not(:has(JSXAttribute[name.name=/^(class|className)$/] :matches(Literal[value=/(^| )hy-nostyle( |$)/], TemplateElement[value.cooked=/(^| )hy-nostyle( |$)/])))", message: "Native <button> must include the `hy-nostyle` class so Homey's host button stylesheet can't bleed light-grey chrome onto it in dark theme (see style.css host-bleed notes)." },
        // NB: <label> needs no such guard — unlike buttons, PELS already carries a
        // global `label { … !important }` override (style.css:146) that beats the
        // host `label:not(.hy-nostyle)` rule for every label, static or dynamic.
        // The regression in homey-button-bleed.spec.ts guards that override.
      ],
    },
  },
  {
    files: ['packages/settings-ui/src/**/*.tsx'],
    plugins: { sonarjs },
    rules: TSX_SIZE_RULES,
  },
  ...tsxSizeCeilingBlocks,
  {
    // The WebView bundle: each widget's public/** and the browser-safe
    // widgets/_shared modules bundled into it.
    files: ['widgets/*/src/public/**/*.ts', 'widgets/_shared/**/*.ts'],
    ignores: ['widgets/_shared/widgetClientLogApi.ts'],
    plugins: {
      functional,
      n: nodePlugin,
      sonarjs,
      unicorn,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: {
        project: './tsconfig.widgets.json',
      },
    },
    rules: browserTypeScriptRules,
  },
  {
    files: ['packages/settings-ui/src/**/*.ts', 'widgets/*/src/public/**/*.ts', 'widgets/_shared/**/*.ts'],
    ignores: ['widgets/_shared/widgetClientLogApi.ts'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  // Seals the Role-2 snapshot boundary: the settings-UI source surface (browser/
  // webview) must consume the decomposed device read-models, never the raw
  // producer-input `TargetDeviceSnapshot`. Every surface — list, detail, price-opt,
  // control-profiles, deadline-plan — was migrated off the name before this gate
  // landed. Tests are intentionally excluded (they build snapshot fixtures).
  // browserTypeScriptRules sets no `no-restricted-imports`, so this block adds it
  // without dropping any existing restriction.
  {
    files: ['packages/settings-ui/src/**/*.ts', 'packages/settings-ui/src/**/*.tsx'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [SETTINGS_UI_SNAPSHOT_FORBID_PATTERN],
      }],
    },
  },
  {
    files: ['packages/settings-ui/test/**/*.ts', 'packages/settings-ui/tests/**/*.ts'],
    plugins: {
      functional,
      n: nodePlugin,
      sonarjs,
      unicorn,
    },
    languageOptions: {
      globals: {
        ...globals.vitest,
        ...globals.node,
      },
      parserOptions: {
        project: false,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/ban-ts-comment': testTsCommentRule,
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unused-vars': 'warn',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      'n/no-missing-import': 'off',
      'n/no-unpublished-import': 'off',
      'n/no-unsupported-features/es-syntax': 'off',
      'complexity': 'off',
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      // `describe > describe > it > callback` is the shape of a table-driven
      // vitest spec, so depth 4 is the norm rather than a smell. Off for the
      // same reason as the other complexity metrics above.
      'max-nested-callbacks': 'off',
      'max-statements': 'off',
      'functional/immutable-data': 'off',
      'sonarjs/cognitive-complexity': 'off',
      'sonarjs/no-identical-functions': 'off',
      'sonarjs/no-duplicated-branches': 'off',
      'max-len': 'off',
      'max-classes-per-file': 'off',
    },
  },
  {
    // packages/settings-ui/src/ui/deviceDetail/index.ts is the device-detail
    // orchestrator: it binds every Setup control's reflect + handler pair to the
    // shared open/refresh lifecycle. Each new per-device setting costs it ~3
    // lines (import, handler registration, reflect call), which is the honest
    // floor for adding a control — the alternative is laundering the same lines
    // into another file that would breach the same cap. Ceiling just above
    // current. Target: <=500 needs the Setup-control registrations extracted
    // into a table-driven registry, at which point this override goes away.
    files: ['packages/settings-ui/src/ui/deviceDetail/index.ts'],
    rules: {
      'max-lines': ['warn', { max: 505, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    // The settings UI and dashboard widgets run inside Homey's WebView, whose
    // console is unreachable on the mobile dashboard — a `console.*` there is a
    // diagnostic that silently disappears (the original "Unable to load with no
    // explanation"). Route problems through the app instead: settings UI via
    // `logSettings*` (→ `settings_ui_log`), widgets via the shared
    // `widgetErrorReporter` (→ each widget's `/log`). Both land in the Homey app
    // log. Generated widget bundles (`widgets/**/*.js`) are already ignored.
    name: 'no-console-in-webview-surfaces',
    files: [
      'packages/settings-ui/src/**/*.ts',
      'packages/settings-ui/src/**/*.tsx',
      'widgets/*/src/**/*.ts',
      'widgets/_shared/**/*.ts',
    ],
    rules: {
      'no-console': 'error',
    },
  },
  // Governance: cap a runtime module's VALUE-import fan-in as a god-module guard
  // (ignoreTypeImports, so type-only deps don't count). Domain/backend modules
  // must stay under 20 distinct runtime deps; this is the responsibility-fan-in
  // signal that line count alone misses. The one legitimately-high file (the
  // composition root) gets the explicit override just below.
  {
    files: ['app.ts', 'api.ts', 'lib/**/*.ts', 'setup/**/*.ts', 'flowCards/**/*.ts', 'drivers/**/*.ts'],
    ignores: ['**/*.test.ts'],
    plugins: { 'import-x': importX },
    rules: {
      'import-x/max-dependencies': ['error', { max: 20, ignoreTypeImports: true }],
    },
  },
  // app.ts is the Homey.App composition root: it constructs and wires the runtime
  // service/adapter objects as fields, so its runtime fan-in is inherently high
  // and not reducible without laundering its field initializers into another
  // setup/* file. Raised 31 -> 32 for `createDeviceReads`. The operative reason is
  // LIFECYCLE, not exclusivity (`setup/appInit/wireDeviceTransport.ts` also holds
  // the concrete transport): the reads must exist from field-init time, because
  // list reads run before `initDeviceManager` — the target-power probe timer calls
  // `ctx.getDeviceDescriptors()` (`setup/appTargetPowerReachabilityWiring.ts`). A
  // `deviceReads` assigned during ordered startup would be `undefined` there, so
  // no `setup/appInit/*` factory can own the construction.
  // Raised 32 -> 33 for the Main-home capacity settings store, likewise
  // constructed here: its
  // SDK-backed port is classified by the lib/power owner, while setup receives
  // only the already-owned component. Public/runtime behavior now lives behind
  // AppHostApi and AppRuntimeApi. Raised 33 -> 34 for ModePriorityCatalog:
  // device/UI reads need its complete-order query from field initialization,
  // before settings and device discovery finish; its immutable preference source
  // is replaced by admitted reads. Setup must not hold this state. This
  // Raised 34 -> 36 for continuous battery planning: the composition root owns
  // the battery-neutral demand forecaster from field initialization, before the
  // main meter pipeline can sample, and the shared form defaults give the
  // pre-wiring API an explicit waiting read. Setup retains neither domain state.
  // This composition root is the single backend exception over 20.
  // Raised 36 -> 38 for the scheduled-action owner and its Flow registration.
  // Both are wired here after userdata/startup is ready; timed actions reuse
  // the existing task/mode command owners and drain before userdata closes.
  // Raised 38 -> 39 for passive heating evidence: the composition root builds
  // Main's collector beside its other Main-meter taps.
  // Raised 39 -> 40 so the battery's Main device reads take the membership
  // owner's rule (`filterDevicesForHome`) instead of an empty list before
  // membership is wired; no setup module that app.ts imports may take lib/home.
  // Raised 40 -> 41 for the shared diagnostics configuration reader: the entry
  // point binds the catalog and control owners for both dumps and reports.
  // Raised 41 -> 42 for the stored device data owner: the holders it clears are
  // owners built here, and it is attached after startup and detached first.
  {
    files: ['app.ts'],
    plugins: { 'import-x': importX },
    rules: {
      'import-x/max-dependencies': ['error', { max: 42, ignoreTypeImports: true }],
    },
  },
  // The device adapter registry is, by design, the only module that imports
  // integration entrypoints (`npm run device:adapters` enforces it), so it
  // grows with each supported integration and nothing else.
  {
    files: ['lib/device/deviceAdapterRegistry.ts'],
    plugins: { 'import-x': importX },
    rules: {
      'import-x/max-dependencies': ['error', { max: 61, ignoreTypeImports: true }],
    },
  },
  // lib/store is the one place `node:sqlite` is named (dependency-cruiser's
  // `no-sqlite-outside-store` keeps it that way). The builtin is still marked
  // experimental in Node 22 but ships unflagged in the app runner's 22.23, and
  // the app pins Node ^22.17; the shared rule's >=18 floor exists for code the
  // WebView and widget toolchains may also load, which this module never is.
  {
    files: ['lib/store/**/*.ts'],
    rules: {
      'n/no-unsupported-features/node-builtins': ['error', {
        version: '^22.17.0',
        allowExperimental: true,
        ignores: ['fetch'],
      }],
    },
  },
);
