import { approvedBehaviourChanges } from '../../scripts/lib/approved-behaviour.mjs';

const SPEC = 'test/approved/evPlugInPlanSdkE2E.test.ts';
const WORKFLOW = '.github/workflows/approved-behaviour.yml';
const workflow = (pin: string, run = 'npx vitest run') => [
  '    steps:',
  '      - name: Checkout repository',
  `        uses: actions/checkout@${pin}`,
  `      - uses: actions/cache@${pin}`,
  `      - run: ${run}`,
].join('\n');

describe('approved behaviour guard', () => {
  it('names added, changed and removed specs', () => {
    expect(approvedBehaviourChanges([
      { file: SPEC, base: 'a', head: 'b' },
      { file: 'test/approved/new.test.ts', base: null, head: 'b' },
      { file: 'test/approved/old.test.ts', base: 'a', head: null },
    ])).toEqual([
      'added test/approved/new.test.ts',
      `changed ${SPEC}`,
      'removed test/approved/old.test.ts',
    ]);
  });

  it.each([
    'vitest.config.approved.mts',
    'scripts/check-approved-behaviour.mjs',
    'scripts/lib/approved-behaviour.mjs',
    WORKFLOW,
    '.github/workflows/approved-behaviour-guard.yml',
  ])('covers %s, which enforces the suite', (file) => {
    expect(approvedBehaviourChanges([{ file, base: 'a', head: 'b' }])).toEqual([`changed ${file}`]);
  });

  it('leaves the other tests and workflows alone', () => {
    expect(approvedBehaviourChanges([
      { file: 'test/e2e/evCarLinkSdkE2E.test.ts', base: 'a', head: 'b' },
      { file: 'test/mocks/homey.ts', base: 'a', head: 'b' },
      { file: '.github/workflows/test.yml', base: 'a', head: 'b' },
    ])).toEqual([]);
  });

  it('accepts a workflow change that only moves action pins', () => {
    expect(approvedBehaviourChanges([
      { file: WORKFLOW, base: workflow('aaa # v7.0.1'), head: workflow('bbb # v7.1.0') },
    ])).toEqual([]);
    expect(approvedBehaviourChanges([
      { file: WORKFLOW, base: workflow('aaa # v7.0.1'), head: workflow('bbb # v7.1.0', 'true') },
    ])).toEqual([`changed ${WORKFLOW}`]);
  });
});
