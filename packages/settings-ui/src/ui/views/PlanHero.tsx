import { formatGaugeAmount, type LimitGauge } from '../../../../shared-domain/src/powerSituation/gauge.ts';
import type { HeroPeriod } from '../overviewHeroPeriod.ts';
import { formatHeroHelp } from '../overviewHeroHelp.ts';
import type { OverviewHeroInput } from '../overviewHeroInput.ts';
import { resolveOverviewHero } from '../overviewHero.ts';
import type { PlanSnapshot } from '../planTypes.ts';
import { FactList } from './components/FactList.tsx';
import { Meter, MeterFigure } from './components/Meter.tsx';
import { StatusHero, StatusHeroDetails } from './components/StatusHero.tsx';

const Gauge = ({ gauge, alarming }: { gauge: LimitGauge; alarming: boolean }) => (
  <MeterFigure
    figure={formatGaugeAmount(gauge)}
    reading={gauge.unit}
    limit={gauge.limit?.text ?? null}
  >
    {gauge.limit !== null && <Meter value={gauge.amount} limit={gauge.limit.amount} alarming={alarming} />}
  </MeterFigure>
);

const Period = ({ period }: { period: HeroPeriod }) => (
  <MeterFigure reading={period.label} limit={period.text}>
    <Meter thin value={period.used} projected={period.projected} limit={period.limit} />
  </MeterFigure>
);

export const HeroSkeleton = () => (
  <div class="plan-hero pels-hero" aria-live="polite" aria-busy="true">
    <div class="plan-hero__placeholder pels-skeleton-stack" aria-hidden="true">
      <span class="pels-skeleton pels-skeleton--headline"></span>
      <span class="pels-skeleton pels-skeleton--subline"></span>
      <span class="pels-skeleton pels-skeleton--hero"></span>
    </div>
    <span class="visually-hidden">Loading overview…</span>
  </div>
);

type PlanHeroProps = Omit<OverviewHeroInput, 'meta' | 'devices'> & {
  plan: PlanSnapshot | null;
  /** Changes with each visit to the Overview, which decides anew whether Details opens. */
  visit: number;
};

export const PlanHero = ({ plan, visit, ...facts }: PlanHeroProps) => {
  const meta = plan?.meta;
  if (meta === undefined) return <HeroSkeleton />;
  // Without a measurement nothing computed is honest to draw: the no-readings
  // banner above is the whole surface (owner ruling 2026-09-02).
  if (!meta.powerIsMeasured) return null;
  const hero = resolveOverviewHero({ ...facts, meta, devices: plan?.devices ?? [] });
  return (
    <StatusHero heading={hero.heading} support={hero.support} alarming={hero.needsOwner} help={formatHeroHelp(meta)}>
      <Gauge gauge={hero.gauge} alarming={hero.needsOwner} />
      {hero.period !== null && <Period period={hero.period} />}
      <StatusHeroDetails key={visit} opensByItself={hero.needsOwner} empty={hero.details.length === 0}>
        <FactList facts={hero.details} />
      </StatusHeroDetails>
    </StatusHero>
  );
};
