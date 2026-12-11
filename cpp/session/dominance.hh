#pragma once

#include <algorithm>
#include <cmath>
#include <vector>

// Caller guarantees identical owned upgrades and fixed-mode production.
inline bool contains_fixed_inventory(const idle_events::Frame &a, const idle_events::Frame &b,
                                     const double *rates, int resources) {
    if (a.time > b.time) return false;
    for (int r = 0; r <= resources; ++r) {
        const double aligned = a.stock[r] + rates[r] * (b.time - a.time);
        if (aligned < 0 || aligned < b.stock[r]) return false;
    }
    return true;
}

inline bool dominates_same_upgrades(const idle_events::Frame &a, const idle_events::Frame &b,
                                   const double *rates, int resources, int a_id, int b_id) {
    return contains_fixed_inventory(a,b,rates,resources) &&
        (!contains_fixed_inventory(b,a,rates,resources) || a_id < b_id);
}

struct HybridDominanceScratch {
    struct Segment { int i, j; double u, v; };
    std::vector<Segment> available, required;
};

// A consumable certificate, not a proof about forced-ASAP continuations.
inline bool contains_hybrid_inventory(const idle_events::Frame &a,
        const idle_events::Frame &b, const idle_events::TogglePhase &phase,
        int resources, HybridDominanceScratch &scratch) {
    using Segment = HybridDominanceScratch::Segment;
    if (!std::isfinite(a.time) || !std::isfinite(b.time) || a.time > b.time) return false;
    double surplus[5]{};
    const auto lower = [](double x) { return x == 0. ? 0. : std::nextafter(x, -idle_events::INF); };
    const auto upper = [](double x) { return x == 0. ? 0. : std::nextafter(x, idle_events::INF); };
    const double elapsed = lower(b.time - a.time);
    const auto product = [&](double x, double y, bool demand) {
        const double value = x*y;
        if (!x || !y || x == 1. || y == 1.) return value;
        if (!value) return demand ? std::numeric_limits<double>::denorm_min() : 0.;
        return demand ? upper(value) : lower(value);
    };
    for (int j = 0; j <= resources; ++j) {
        if (!std::isfinite(a.stock[j]) || !std::isfinite(b.stock[j]) ||
            !std::isfinite(phase.pure[j]) || a.stock[j] < 0. || b.stock[j] < 0. || phase.pure[j] < 0.)
            return false;
        const double aligned = elapsed && phase.pure[j]
            ? lower(a.stock[j] + lower(elapsed * phase.pure[j])) : a.stock[j];
        if (!std::isfinite(aligned) || aligned < b.stock[j]) return false;
        surplus[j] = aligned == b.stock[j] ? 0. : b.stock[j] == 0. ? aligned : lower(aligned - b.stock[j]);
    }
    auto valid_lots = [&](const auto &lots) {
        if (!lots) return true;
        if (lots->size() > 4096) return false;
        for (const auto &lot : *lots)
            if (!std::isfinite(lot.seconds) || !std::isfinite(lot.regular_rate) ||
                !std::isfinite(lot.alternate_rate) || lot.seconds < 0. || lot.regular_rate < 0. ||
                lot.alternate_rate < 0. || lot.regular > resources || lot.alternate > resources ||
                lot.regular == lot.alternate) return false;
        return true;
    };
    if (!valid_lots(a.flex) || !valid_lots(b.flex)) return false;
    // Identical immutable balances need no arithmetic or provenance comparison.
    if (a.flex == b.flex) return true;
    if (a.flex && b.flex && a.flex->size() == b.flex->size()) {
        bool same = true;
        for (size_t i = 0; i < a.flex->size(); ++i) {
            const auto &x = (*a.flex)[i], &y = (*b.flex)[i];
            same &= x.regular == y.regular && x.alternate == y.alternate &&
                x.regular_rate == y.regular_rate && x.alternate_rate == y.alternate_rate &&
                x.seconds >= y.seconds;
        }
        if (same) return true;
    }
    scratch.available.clear(); scratch.required.clear();
    auto append = [&](auto &out, const idle_events::HybridLot &lot, double seconds, bool demand) {
        if (!std::isfinite(seconds) || !std::isfinite(lot.regular_rate) ||
            !std::isfinite(lot.alternate_rate) || seconds < 0. || lot.regular_rate < 0. ||
            lot.alternate_rate < 0. || lot.regular > resources || lot.alternate > resources ||
            lot.regular == lot.alternate) return false;
        if (!seconds) return true;
        Segment s{lot.regular, lot.alternate, product(seconds,lot.regular_rate,demand),
            product(seconds,lot.alternate_rate,demand)};
        if (!std::isfinite(s.u) || !std::isfinite(s.v)) return false;
        if (s.i > s.j) { std::swap(s.i,s.j); std::swap(s.u,s.v); }
        out.push_back(s);
        return true;
    };
    if (a.flex) for (const auto &lot : *a.flex)
        if (!append(scratch.available,lot,lot.seconds,false)) return false;
    if (b.flex) for (const auto &lot : *b.flex)
        if (!append(scratch.required,lot,lot.seconds,true)) return false;
    if (elapsed) for (int c = 0; c < idle_events::MAX_CHAMPIONS; ++c) {
        idle_events::HybridLot lot{};
        bool first = false, second = false;
        for (int j = 0; j <= resources; ++j) {
            if (phase.modes[c][0][j] > 0.) { lot.regular = j; lot.regular_rate = phase.modes[c][0][j]; first = true; }
            if (phase.modes[c][1][j] > 0.) { lot.alternate = j; lot.alternate_rate = phase.modes[c][1][j]; second = true; }
        }
        if (first != second) return false;
        if (first && !append(scratch.available,lot,elapsed,false)) return false;
    }
    size_t comparisons = 0;
    for (auto need : scratch.required) {
        // Reserve disjoint fractions; different ratios may substitute for one another.
        for (auto &have : scratch.available) {
            if (++comparisons > 4096) return false;
            if (have.i != need.i || have.j != need.j || (!have.u && !have.v)) continue;
            double fraction = 1.;
            if (have.u > 0. && have.v > 0.)
                fraction = std::min(1.,upper(std::max(need.u / have.u, need.v / have.v)));
            const double u = lower(have.u * fraction), v = lower(have.v * fraction);
            need.u = need.u > u ? upper(need.u - u) : 0.;
            need.v = need.v > v ? upper(need.v - v) : 0.;
            if (fraction == 1.) { have.u = have.v = 0.; }
            else {
                have.u = std::max(0.,lower(have.u - upper(have.u * fraction)));
                have.v = std::max(0.,lower(have.v - upper(have.v * fraction)));
            }
            if (!need.u && !need.v) break;
        }
        if (surplus[need.i] < need.u || surplus[need.j] < need.v) return false;
        surplus[need.i] = surplus[need.i] == need.u ? 0. : lower(surplus[need.i] - need.u);
        surplus[need.j] = surplus[need.j] == need.v ? 0. : lower(surplus[need.j] - need.v);
    }
    return true;
}

inline bool dominates_hybrid_same_upgrades(const idle_events::Frame &a,
        const idle_events::Frame &b, const idle_events::TogglePhase &phase,
        int resources, int a_id, int b_id, HybridDominanceScratch &scratch) {
    return contains_hybrid_inventory(a,b,phase,resources,scratch) &&
        (!contains_hybrid_inventory(b,a,phase,resources,scratch) || a_id < b_id);
}
