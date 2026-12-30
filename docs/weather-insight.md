---
title: "Weather Insight: Forecast Tomorrow's Energy Use"
description: How PELS learns how outdoor temperature drives your home's daily energy use, forecasts tomorrow's total, and checks it against your daily budget.
---

# Weather Insight

Weather insight learns how your home's daily energy use changes with the weather, then looks at tomorrow's forecast and tells you, the evening before, whether tomorrow is likely to fit inside your daily budget. It answers the one question a daily budget can't answer on its own: *"what number should I even set, and is tomorrow going to blow it?"*

It does this in two parts:

- **It learns your home.** PELS matches your past daily energy use against the outdoor temperature on each of those days, building a plain-language picture of your home — roughly how much it uses on a mild day, and how much more it uses for each degree colder.
- **It looks at tomorrow.** PELS fetches tomorrow's forecast for your location from [MET Norway](https://www.met.no/) and combines it with what it learned to predict tomorrow's total energy use, and to suggest a daily budget that should cover it.

The whole feature is **optional and off by default.** Its main job is to help you choose and trust a [daily budget](daily-budget.md). It also makes [Smart tasks](smart-tasks.md) and battery planning expect the right heating for the weather.

## Why turn it on?

- **Stop guessing the daily budget number.** Picking a daily kWh target is the hardest part of setting up a budget. Weather insight turns "is 50 kWh about right?" into "tomorrow will likely use 38–50 kWh, so 50 covers it." You can read the suggestion and set the budget yourself, or let PELS apply it for you.
- **Get a heads-up the night before.** On a cold snap, weather insight warns you that tomorrow may use the whole budget — *before* the day starts, not after the 24-hour usage data finally catches up. That early warning is the difference between adjusting a setting and reading a post-mortem.
- **Plan around your heating.** PELS learns how each heater's own use follows the outdoor temperature. Smart tasks and battery planning then expect more from it on a cold day and less on a mild one.
- **See that it actually learned your home.** The detail view shows the numbers and the chart behind every prediction, so you can check what PELS learned against your own intuition rather than trusting a black box.

**You may not need it.** Without a daily budget, Smart tasks or a planned battery, there is nothing for it to feed. And if your home's energy use barely changes with the weather — common for homes without electric heating — weather insight will tell you so rather than invent a pattern.

## Turning it on

Open **Settings → Weather insight** and turn on the master switch, then pick the device that measures your **outdoor** temperature. PELS confirms the device works straight away with a live reading, so you don't have to wait weeks to find out you picked the wrong sensor.

![PELS Settings, Weather insight sub-page: a master "Weather insight" switch turned on, an "Outdoor temperature device" picker set to "Outdoor sensor" with a green "Reading 4 °C now" line confirming it works, an off-by-default "Apply the suggestion automatically" switch, and a "See tomorrow's outlook in Budget" link.](screenshots/weather-insight/settings.png)
*Figure 1. Settings → Weather insight. Turn on the master switch and pick the device that reads outdoor temperature. Tomorrow's forecast comes from MET Norway automatically — there is no forecast device to configure. The live "Reading 4 °C now" line confirms the sensor before PELS starts learning.*

**It needs about 21 days of data — but usually not 21 days of waiting.** PELS needs roughly **21 usable days** of paired usage and temperature before it shows an estimate. When you turn it on, it reads up to a year of your past usage and matches it against past temperatures, so a home that already has that history reaches the threshold soon after setup instead of waiting three weeks of fresh measurements. Until it's ready, the Budget page shows a short "learning your home" card with a day count, and the chart fills in as the data arrives.

## Tomorrow's outlook on the Budget page

Once PELS has learned enough, a **Tomorrow** card appears at the bottom of the [Budget](daily-budget.md) page — after the chart, so it never displaces the at-a-glance "where will I land today?" summary.

![PELS Budget page Tomorrow card: title "Tomorrow: around 2 °C", "Forecast for tomorrow's average", "Low −4 °C · High 6 °C", rows for Expected usage 38–50 kWh, Suggested daily budget 48 kWh, and Your daily budget 50 kWh, a verdict line "Your budget covers tomorrow with room to spare.", a "Weather data from MET Norway" attribution, and Adjust budget / Weather details buttons.](screenshots/weather-insight/tomorrow-card.png)
*Figure 2. The Tomorrow card answers, "is tomorrow going to fit?" It shows tomorrow's forecast temperature and swing, the expected usage range, the budget PELS suggests, your current budget, and a one-line verdict comparing the two.*

The rows mean:

| Row | What it tells you |
| --- | --- |
| **Expected usage** | The range PELS expects tomorrow's total to land in, given the forecast and what it learned. A wider range means more uncertainty. |
| **Suggested daily budget** | A daily budget that should comfortably cover tomorrow. Display-only unless you opt in to auto-apply. |
| **Your daily budget** | Your current daily budget, for comparison. |

The **verdict line** is the headline. It says, in plain words, how your current budget compares with what tomorrow is expected to need:

- *"Your budget covers tomorrow with room to spare."* — comfortable.
- *"Your budget should cover tomorrow."* — fine, with less slack.
- *"Tomorrow may be tight — a cold evening could use the whole budget."* — a heads-up for a day whose forecast evening runs cold.
- *"Tomorrow may be tight — a heavier-than-usual day could use the whole budget."* — the same heads-up when the evening is not forecast to run cold.
- *"Tomorrow likely needs more than your budget. PELS will hold managed devices back to stay inside it."* — your budget is below what tomorrow is expected to need, so managed devices will be paced harder to stay within it.

A **Rough estimate** chip appears when tomorrow is colder than anything PELS has measured, or when recent days have drifted from the usual pattern — its companion line explains why the range is wider than usual.

### When the suggestion is raised

The suggestion follows the forecast, but it also learns from how recent days went against your budget. When recent days show your budget was set too low, PELS adds a correction on top of the forecast and says why in a line under the suggestion:

- *"Your budget has recently been limiting your devices, so the suggestion is raised to match."* PELS held devices back for the budget and they did not catch up later the same day, or a smart task missed its deadline because the budget ran out.
- *"The suggestion includes extra room based on recent demand."* The correction is still in place, but no device has recently been proven held back. It may come from usage counted toward the budget ending a day above it, from heater demand the budget held back earlier, or from a smart task that missed its deadline because of the budget, and it fades over several days after the last of them.

When the correction is at least 1 kWh, the line names it: *"… 6.0 kWh of the suggestion covers recent demand beyond your budget."*, or for the second case *"The suggestion includes 6.0 kWh of extra room based on recent demand."* The number is the part of the suggestion the correction accounts for, not the whole difference from your current budget, since the suggestion also includes ordinary headroom.

Only usage counted toward your daily budget can count as going over it. Energy used by devices allowed beyond today's budget still shows in your real usage, but it never counts as going over the budget. The correction grows by at most 10 kWh per day and never goes past what your power limits allow in a day: the peak demand target minus its safety margin, or the level where PELS starts reducing loads under the grid import limit or main fuse when that is lower or Peak demand target is off. With no power limit on, nothing caps it. It fades on days that bring no new evidence, and fades faster when usage stays under the budget.

## What PELS learned about your home

Tap **Weather details** on the Tomorrow card to see what PELS learned behind the prediction. This is the page to open when you want to check that PELS actually understands your home.

It opens with a plain-language summary and a per-day breakdown:

![PELS Weather insight detail, summary card: "Your home uses about 23 kWh on a warm day, and about 1.8 kWh more for each degree below ≈ 13 °C." with "Based on 287 days over the last year." and "Yesterday: 37 kWh — about what's typical for 4 °C."](screenshots/weather-insight/home-summary.png)
*Figure 3. The summary sentence describes your home the way you'd describe it to a neighbour: a warm-day baseline, plus how much each degree of cold adds. The "yesterday" line sanity-checks the estimate against the most recent real day.*

![PELS Weather insight detail, "Your home in numbers" card: Warm-day usage ≈ 23 kWh/day, Each degree colder +1.8 kWh/day, Heating kicks in below ≈ 13 °C, "Based on 287 days, backfilled from your usage history.", and a "More detail" expander.](screenshots/weather-insight/home-in-numbers.png)
*Figure 4. The same picture as numbers. "Heating kicks in below" is the balance point — the outdoor temperature where your home starts spending energy on heating. The "More detail" expander adds the uncertainty range and, for heat-pump homes, a note about steeper usage on the coldest days.*

Below that, a chart plots every day of the last year so you can see the pattern with your own eyes:

![PELS Weather insight scatter chart "Usage and outside temperature": dots for each day's energy use against outdoor temperature, sloping up as it gets colder and flattening out in mild weather, with an estimate line, a balance-point tick, a hollow "Tomorrow" marker, and a coverage band reading "Solid from −5 °C to 20 °C. Few days colder than −5 °C — estimates there are rougher."](screenshots/weather-insight/usage-vs-temperature.png)
*Figure 5. Each dot is one day. The line is PELS's estimate of typical usage at a given temperature; the hollow dot is tomorrow's forecast placed on it. The band under the chart shows which temperatures PELS has plenty of data for (darker) versus few (lighter) — so you can tell where the estimate is solid and where it's a rougher guess.*

## When tomorrow needs more than your peak demand target

If tomorrow's expected usage is more than your [peak demand target](/glossary#hard-cap) could deliver across a whole day, the Tomorrow card replaces the calm verdict with a warning.

![PELS Tomorrow card warning that expected usage may exceed what the peak demand target allows](screenshots/weather-insight/over-cap-warning.png)
*Figure 6. When the suggestion bumps against the peak demand target, PELS warns you plainly and tells you what will happen: it holds the cap and limits some managed usage in the coldest hours.*

The peak demand target is your **grid tariff step** (effekttrinn) — not a budget you can nudge up to make the warning go away. Raising it to fit a cold day would defeat its purpose. The honest response to this warning is to expect that managed devices (water heater, floor heating, EV charging) will be paced harder in the coldest hours, and to plan flexible load accordingly.

When the **Grid import limit** or the **Main fuse** sets the day's ceiling instead (Peak demand target is off, or that limit is the lower one), the same warning names it: *"Tomorrow may need more than your grid import limit allows"* or *"Tomorrow may need more than your main fuse allows"*, and says PELS will reduce flexible loads near the limit, so some managed usage may be limited in the coldest hours. With no power limit on, nothing caps the suggestion and the warning never shows.

## When the forecast isn't available

Tomorrow's forecast comes from a live MET Norway request keyed to your Homey hub's location. When PELS can't get a usable forecast, the prediction comes from what the last several days of weather suggest. If the service is briefly unavailable, the card reads *"Forecast unavailable — showing what recent weather suggests."* If your hub has no location set, the card says so: *"Showing what recent weather suggests: your Homey has no location set. Set it in the Homey app to get tomorrow's forecast."* The forecast returns once the location is set.

The *"Weather data from MET Norway"* attribution on the card and in the detail view is required by MET's terms whenever forecast data is shown.

## Auto-applying the suggested budget

By default the suggestion is **display-only** — *Adjust budget* opens the normal [budget adjust flow](daily-budget.md#where-to-configure-it) with nothing pre-filled, so you stay in control of the number.

If you'd rather not think about it, turn on **Apply the suggestion automatically** on the Settings sub-page (Figure 1). Each day, PELS replaces your daily budget with that day's suggested value. This is the most hands-off way to run a budget that tracks the weather. It is off by default, and it does nothing unless the daily budget itself is enabled — the sub-page tells you so if it isn't.

## What it doesn't do

Weather insight is deliberately scoped. It does **not**:

- **Predict tomorrow's cost.** It predicts kWh, not kroner — prices for the next day aren't fully known when the outlook is built. To shift usage toward cheaper hours, that's the [daily budget's price shaping](daily-budget.md#how-the-plan-works-high-level).
- **Appear outside Budget and Settings.** Nothing on Overview, Usage or widgets. The outlook lives where the "where will I land?" question already lives. With **Apply the suggestion automatically** on, the **Daily budget adjusted for the weather forecast** Flow trigger fires once a day when PELS sets the budget.
- **Handle cooling well yet.** PELS currently assumes colder days use more energy. A home that runs air conditioning on hot days may be under-estimated on the first warm days of the season; PELS fills that in as it sees warm-weather data.

## How it fits with the daily budget

Weather insight is an **input to the daily budget**, not a separate controller. The suggestion and verdict are about the daily budget's number; the daily budget is what actually paces your home. And the daily budget, in turn, never overrides the selected-period peak demand target.

So the chain is: weather insight suggests a number → the [daily budget](daily-budget.md) paces the day toward it → the [peak demand target](technical.md) protects your grid connection no matter what. For how PELS makes decisions across all three, see [How PELS decides](how-pels-decides.md).

## Terminology

Shared capacity terminology and units are defined in the [Glossary](/glossary). Weather-insight-specific terms:

- **Balance point** ("Heating kicks in below") — the outdoor temperature where your home starts spending extra energy on heating. Above it, usage is roughly flat; below it, usage climbs with the cold.
- **Warm-day usage** — the roughly flat daily energy your home uses when it isn't heating: lights, appliances, hot water, standby. Distinct from "background usage" in the daily budget, which is about devices PELS doesn't manage. Once PELS has seen both summer and winter, it also learns whether your home uses more in the dark half of the year at the same temperature (more lighting, more time indoors, less sun through the windows). If it does, warm-day usage and the estimate line are shown for tomorrow's time of year.
- **Expected usage range** — the spread PELS expects tomorrow's total to fall within. It widens when the forecast is colder than anything measured, or when recent days have drifted from the pattern.
