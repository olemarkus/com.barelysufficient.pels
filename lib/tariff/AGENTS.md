# Swedish grid tariff catalogue

This owner handles directory discovery, version admission, caching, and refresh of
the selected public tariff. It resolves the declared Stockholm calendar once for
both energy rates and power charges. A failed read retains accepted versions with
their original validity; an authoritative gap is uncovered.

Keep energy and power facets independently validated. Prices consume energy rates
through the price-owned port wired in setup. The capacity policy in `lib/power/`
consumes the power facet, owns the target and schedule, and applies its conservative
fallback for uncovered periods. The catalogue never decides a target or a price
source, and cannot import either consumer.
