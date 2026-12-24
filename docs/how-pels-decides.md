---
title: "How PELS Decides: The Measure, Plan, Act Loop in Plain English"
description: "How PELS works in plain language: the loop it runs when your power changes, what it protects first, what it turns down and how it brings devices back."
---

# How PELS Decides

You don't need to know the internals to trust PELS, but a simple mental model
helps. This page is the big picture in plain language. For the exact rules and
numbers, see the [Technical Reference](/technical); for definitions of any word
here, see the [Glossary](/glossary).

## One loop, over and over

Every time your whole-home power reading changes, PELS runs the same short loop:

<figure class="docs-figure">
  <img class="docs-diagram" src="/diagrams/pels-control-loop.svg" alt="Diagram showing whole-home power data flowing into PELS, PELS applying peak demand target, priorities, prices, modes and Smart tasks, and then managing EV charging, hot water, heating and ventilation." />
  <figcaption>PELS sits between your power meter and your big loads, deciding what should run, pause, or resume every hour.</figcaption>
</figure>

1. **Measure.** Read how much power the home is drawing right now (from
   [Homey Energy](/homey-energy) or a Flow).
2. **Plan.** Compare that against your [peak demand target](/glossary#hard-cap), today's
   [daily budget](/glossary#daily-budget), prices, the active [mode](/glossary#mode),
   and any [Smart tasks](/glossary#smart-task).
3. **Act.** Lower, pause, or resume the [managed devices](/glossary#managed-vs-background-usage)
   it controls — gently, with short cool-downs so nothing flaps on and off.

Without a whole-home meter, PELS runs the same loop when prices change and as
Smart task deadlines approach. It plans devices on prices and, with solar
panels, on the [estimated solar surplus](/solar#solar-without-a-whole-home-meter),
without power limits.

The next reading starts the loop again, so PELS keeps adapting to what actually
happened.

## What PELS protects, in order

The features stack. Each one works *inside* the one above it, so they never fight:

1. **Your power limits come first.** With a [peak demand target](/glossary#hard-cap) on,
   PELS keeps the home's average power for each capacity period (hour or
   quarter-hour) under it, and only a projected breach of that target triggers
   the urgent alert, because crossing it costs you a higher capacity tariff step.
   A grid import limit or main fuse keeps the current import under that level.
2. **The daily budget paces the day.** If you've set one, PELS spreads your kWh
   target across the day and slows the home down when it's running ahead — but
   only ever makes PELS *more* cautious, never less. It's a soft target, not an
   alarm.
3. **Prices steer flexible load.** With a price source, PELS nudges water heaters,
   floor heating, and charging toward the cheapest hours, and trims comfort
   slightly in the priciest ones — all still under the cap.
4. **Smart tasks reserve attention for deadlines.** When one device must be ready
   by a time, a [Smart task](/smart-tasks) gives it the hours it needs — still
   inside everything above.

## How PELS chooses what to turn down

PELS reacts at the [safe pace](/glossary#safe-pace): the power level that keeps
the remaining energy allowance on track. During an under-used hour it can sit
above the peak demand target minus your [safety margin](/glossary#safety-margin), then
tighten toward that steady rate as the hour ends. On the 15-minute period it
never rises above that rate. A tighter daily budget can lower the pace further.
When the home crosses the safe pace, PELS eases devices off
**in [priority](/glossary#priority) order**:
the least important device (highest priority number) goes first, the most
important stays running longest. Priorities are per [mode](/glossary#mode), so
your bedroom can outrank the water heater at night and not during the day.

### Where a home battery fits

A [home battery](/glossary#home-battery) shares spare solar with your devices
in priority order. It is last by default, so devices get the sun first. When
your home needs help holding its power limit, PELS can reduce grid charging or
use available battery power before limiting other devices. Spare-solar charging
keeps its place in the priority order. If the battery cannot cover the whole
peak, PELS limits devices for the rest. See
[Solar and a home battery](/use-cases/homey-solar-home-battery).

## How PELS brings devices back

As power frees up, PELS resumes devices in **priority order**, most important
first. It waits between steps so devices don't rapidly flip on and off: 60 seconds
after limiting, and after a resume until the resumed device starts drawing
power, for at most 5–10 minutes. If the day is
running ahead of its daily budget, resumes wait a little longer.

## What you set vs what PELS does

| You decide (once) | PELS handles (every hour) |
| --- | --- |
| The peak demand target and safety margin | Watching live power and projecting the hour |
| Which devices are managed, and which it may limit | Easing devices off before the cap |
| Priorities and target temperatures per mode | Choosing what to turn down, and what to keep |
| An optional daily budget and price source | Shifting flexible load into cheaper hours |
| Smart tasks for things that must be ready | Bringing devices back as power returns |

Use a schedule to change modes at fixed times or a Homey Flow to change them on events such as arriving home. When something
looks off, the [Troubleshooting guide](/troubleshooting) maps symptoms to fixes.

## Where to go next

- [Getting Started](/getting-started) — install and first setup
- [Compare Cost-Saving Functions](/cost-saving-functions) — which feature solves your problem
- [Glossary](/glossary) — any term, defined
- [Technical Reference](/technical) — the exact rules and numbers
