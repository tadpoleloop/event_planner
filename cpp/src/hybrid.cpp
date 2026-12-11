#include "idle_events/model.hpp"

#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace idle_events {

Model::HybridRates Model::hybrid_rates(const Frame &s, double *pure) const {
    std::fill(pure, pure + 5, 0.);
    HybridRates current;
    for (int champ = 0; champ < n_champions; ++champ) {
        int level = s.levels[champ];
        if (!level)
            continue;
        int flags = mode_flags[champ];
        const double speed = flags & 2 ? .05 * (speed2_slot < 0 ? 0 : s.levels[speed2_slot])
                                       : ad_speed + .05 * s.levels[speed_slot];
        const double factor = 1. / (duration[champ] * (1. - speed));
        auto rate = [&](double raw, int resource) {
            if (resource == n_resources)
                return raw * factor * (1. + .25 * s.levels[damage_slot]);
            return (raw > 0 ? raw + s.levels[n_champions + resource] + gem_level : raw) * factor;
        };
        if (!(flags & 1)) {
            for (int j = 0; j <= n_resources; ++j)
                pure[j] += rate(revenue[champ][level][j], j);
            continue;
        }

        HybridLot lot{0., 0., 0., 0, 0, uint8_t(champ), uint8_t(s.depth)};
        for (int j = 0; j <= n_resources; ++j) {
            if (revenue[champ][level][j] > 0) {
                lot.regular = uint8_t(j);
                lot.regular_rate = rate(revenue[champ][level][j], j);
            }
            if (alternate_revenue[champ][level][j] > 0) {
                lot.alternate = uint8_t(j);
                lot.alternate_rate = rate(alternate_revenue[champ][level][j], j);
            }
        }
        current.lots[current.count++] = lot;
    }
    return current;
}

bool Model::toggle_phases(Frame state, const uint8_t *order, int length, TogglePhase *phases) const {
    for (int i = 0; i <= length; ++i) {
        auto &phase = phases[i];
        phase = {};
        for (const auto &lot : hybrid_rates(state, phase.pure)) {
            phase.modes[lot.champion][0][lot.regular] = lot.regular_rate;
            phase.modes[lot.champion][1][lot.alternate] = lot.alternate_rate;
        }
        if (i < length) {
            if (!legal(state, order[i]))
                return false;
            ++state.levels[actions[order[i]].slot];
        }
    }
    return true;
}

bool Model::buy_hybrid(const Frame &s, int id, double horizon, double not_before,
                       Frame &out, double *alternate_seconds) const {
    if (s.depth >= MAX_ACTIONS || not_before > horizon)
        return false;
    const auto &a = actions[id];
    if (not_before <= s.time && s.time <= horizon &&
        std::equal(a.cost, a.cost + n_resources, s.stock,
                   [](double cost, double stock) { return cost <= stock; })) {
        out = s;
        for (int j = 0; j < n_resources; ++j)
            out.stock[j] -= a.cost[j];
        ++out.levels[a.slot];
        out.moves[out.depth++] = uint8_t(id);
        return true;
    }
    double pure[5];
    const auto current = hybrid_rates(s, pure);
    auto lots = s.flex ? *s.flex : std::vector<HybridLot>{};
    const size_t old_count = lots.size();
    lots.insert(lots.end(), current.begin(), current.end());

    struct Source {
        size_t index;
        double rate, tradeoff;
        bool alternate, shared;
    };
    std::array<std::vector<Source>, 4> sources;
    for (size_t i = 0; i < lots.size(); ++i) {
        const auto &lot = lots[i];
        if (a.cost[lot.regular] > s.stock[lot.regular])
            sources[lot.regular].push_back({i, lot.regular_rate, lot.alternate_rate / lot.regular_rate,
                                            false, lot.alternate != n_resources});
        if (lot.alternate != n_resources && a.cost[lot.alternate] > s.stock[lot.alternate])
            sources[lot.alternate].push_back({i, lot.alternate_rate,
                                              lot.regular_rate / lot.alternate_rate, true, true});
    }
    for (int j = 0; j < n_resources; ++j)
        if (a.cost[j] > s.stock[j])
            std::sort(sources[j].begin(), sources[j].end(), [](const Source &l, const Source &r) {
                if (l.shared != r.shared)
                    return l.shared < r.shared;
                if (l.tradeoff != r.tradeoff)
                    return l.tradeoff < r.tradeoff;
                return l.index < r.index;
            });

    std::array<double, MAX_ACTIONS * MAX_CHAMPIONS> left;
    auto pay = [&](double wait, bool commit) {
        for (size_t i = 0; i < lots.size(); ++i)
            left[i] = i < old_count ? lots[i].seconds : wait;
        for (int j = 0; j < n_resources; ++j) {
            double missing = a.cost[j] - (s.stock[j] + pure[j] * wait);
            for (const auto &source : sources[j]) {
                if (missing <= 0.)
                    break;
                double seconds = std::min(left[source.index], missing / source.rate);
                left[source.index] -= seconds;
                missing -= seconds * source.rate;
                if (commit && alternate_seconds && source.alternate) {
                    const auto &lot = lots[source.index];
                    alternate_seconds[lot.phase * MAX_CHAMPIONS + lot.champion] += seconds;
                }
            }
            if (missing > std::max(1e-9, a.cost[j] * 1e-13))
                return false;
        }
        return true;
    };
    double wait = std::max(0., not_before - s.time);
    double bound = 0.;
    double one_reserve[4]{}, one_rate[4]{};
    for (int j = 0; j < n_resources; ++j) {
        double missing = a.cost[j] - s.stock[j];
        if (missing <= 0.)
            continue;
        double rate = pure[j], reserve = 0.;
        for (const auto &source : sources[j]) {
            if (source.index < old_count) {
                reserve += lots[source.index].seconds * source.rate;
                if (!source.shared)
                    one_reserve[j] += lots[source.index].seconds * source.rate;
            } else {
                rate += source.rate;
                if (!source.shared)
                    one_rate[j] += source.rate;
            }
        }
        if (rate > 0.) {
            // The maximum independent wait is exact if the currencies can be paid together.
            wait = std::max(wait, (missing - reserve) / rate);
            bound += missing / rate;
        } else if (missing - reserve > std::max(1e-9, a.cost[j] * 1e-13)) {
            return false;
        }
    }
    const double independent_wait = wait;
    bool paid = s.time + wait <= horizon && pay(wait, false);
    if (!paid) {
        bool direct_ok = true;
        auto constrain = [&](double missing, double rate, double cost) {
            if (!std::isfinite(missing) || !std::isfinite(rate)) {
                direct_ok = false;
            } else if (rate > 0.) {
                const double candidate = missing / rate;
                if (std::isfinite(candidate))
                    wait = std::max(wait, candidate);
                else
                    direct_ok = false;
            } else if (missing > std::max(1e-9, cost * 1e-13)) {
                direct_ok = false;
            }
        };
        for (int j = 0; j < n_resources; ++j) {
            if (a.cost[j] <= s.stock[j])
                continue;
            int other = -1;
            double old_a = 0., old_b = 0., new_a = 0., new_b = 0.;
            for (const auto &source : sources[j]) {
                if (!source.shared)
                    continue;
                const auto &lot = lots[source.index];
                other = source.alternate ? lot.regular : lot.alternate;
                if (other <= j || a.cost[other] <= s.stock[other])
                    break;
                const double b = source.alternate ? lot.regular_rate : lot.alternate_rate;
                if (source.index < old_count)
                    old_b += lots[source.index].seconds * b;
                else
                    new_b += b;
            }
            if (other <= j || a.cost[other] <= s.stock[other])
                continue;
            // Disjoint pairs need only the axes and each historical/current exchange slope.
            for (const auto &source : sources[j]) {
                if (!source.shared)
                    continue;
                const auto &lot = lots[source.index];
                const double b = source.alternate ? lot.regular_rate : lot.alternate_rate;
                const double scale = std::max(source.rate, b);
                const double wa = b / scale, wb = source.rate / scale;
                constrain(wa * (a.cost[j] - s.stock[j] - one_reserve[j]) +
                              wb * (a.cost[other] - s.stock[other] - one_reserve[other]) -
                              (wa * old_a + wb * old_b),
                          wa * (pure[j] + one_rate[j]) + wb * (pure[other] + one_rate[other]) +
                              wa * new_a + wb * new_b,
                          wa * a.cost[j] + wb * a.cost[other]);
                if (source.index < old_count) {
                    old_a += lots[source.index].seconds * source.rate;
                    old_b -= lots[source.index].seconds * b;
                } else {
                    new_a += source.rate;
                    new_b -= b;
                }
            }
        }
        paid = direct_ok && s.time + wait <= horizon && pay(wait, false);
        for (int repair = 0; !paid && direct_ok && repair < 4; ++repair) {
            wait = std::nextafter(wait, INF);
            paid = std::isfinite(wait) && s.time + wait <= horizon && pay(wait, false);
        }
    }
    if (!paid) {
        // Preserve the established numerical path when direct rounding has no witness.
        wait = independent_wait;
        if (s.time + wait > horizon)
            return false;
        paid = pay(wait, false);
    }
    if (!paid) {
        double low = wait;
        double high = std::min(horizon - s.time, wait + bound + std::max(1e-8, bound * 1e-12));
        if (high < low || !pay(high, false))
            return false;
        while (high - low > std::max(1e-8, high * 1e-13)) {
            double middle = low + (high - low) / 2.;
            if (pay(middle, false))
                high = middle;
            else
                low = middle;
        }
        wait = high;
        if (!pay(wait, false))
            return false;
    }
    if (alternate_seconds && !pay(wait, true))
        return false;
    out = s;
    out.time += wait;
    for (int j = 0; j < n_resources; ++j)
        out.stock[j] = std::max(0., s.stock[j] + pure[j] * wait - a.cost[j]);
    out.stock[n_resources] += pure[n_resources] * wait;
    size_t kept = 0;
    for (size_t i = 0; i < lots.size(); ++i)
        if (left[i] > 0.) {
            // Only timeline replay needs to know the original wait for each lot.
            if (!alternate_seconds && i >= old_count) {
                const auto &lot = lots[i];
                auto previous = std::find_if(std::make_reverse_iterator(lots.begin() + kept),
                                             lots.rend(), [&](const HybridLot &other) {
                    return other.champion == lot.champion;
                });
                if (previous != lots.rend() && previous->regular_rate == lot.regular_rate &&
                    previous->alternate_rate == lot.alternate_rate) {
                    previous->seconds += left[i];
                    continue;
                }
            }
            lots[kept] = lots[i];
            lots[kept++].seconds = left[i];
        }
    lots.resize(kept);
    out.flex = lots.empty() ? nullptr : std::make_shared<const std::vector<HybridLot>>(std::move(lots));
    ++out.levels[a.slot];
    out.moves[out.depth++] = uint8_t(id);
    return true;
}

double Model::finish_hybrid(const Frame &s, double rate, double goal, double horizon) const {
    double damage = s.stock[n_resources];
    if (s.flex)
        for (const auto &lot : *s.flex)
            if (lot.alternate == n_resources)
                damage += lot.alternate_rate * lot.seconds;
    double finish = damage >= goal ? s.time : rate > 0. ? s.time + (goal - damage) / rate : INF;
    return finish <= horizon ? finish : INF;
}

double Model::toggle_trace(Frame state, const uint8_t *order, int length, double goal,
                           WireFrame *frames, double *alternate) const {
    std::fill(alternate, alternate + (length + 1) * MAX_CHAMPIONS, 0.);
    frames[0] = state;
    for (int i = 0; i < length; ++i) {
        Frame next;
        if (!legal(state, order[i]) || !buy_hybrid(state, order[i], INF, 0., next, alternate))
            return INF;
        frames[i + 1] = next;
        state = std::move(next);
    }
    double flow[5];
    const auto current = hybrid_rates(state, flow);
    double damage_rate = flow[n_resources];
    for (const auto &lot : current)
        if (lot.alternate == n_resources)
            damage_rate += lot.alternate_rate;
    const double finish = goal == INF ? state.time : finish_hybrid(state, damage_rate, goal, INF);
    if (!std::isfinite(finish))
        return INF;
    if (state.flex)
        for (const auto &lot : *state.flex)
            if (lot.alternate == n_resources)
                alternate[lot.phase * MAX_CHAMPIONS + lot.champion] += lot.seconds;
    for (const auto &lot : current)
        if (lot.alternate == n_resources)
            alternate[length * MAX_CHAMPIONS + lot.champion] = finish - state.time;

    // Convert the accounting balances to concrete inventory along the chosen timeline.
    double stocks[5];
    std::copy(frames[0].stock, frames[0].stock + 5, stocks);
    for (int i = 0; i <= length; ++i) {
        const double wait = (i < length ? frames[i + 1].time : finish) - frames[i].time;
        for (const auto &lot : hybrid_rates(Frame(frames[i]), flow)) {
            double &seconds = alternate[i * MAX_CHAMPIONS + lot.champion];
            seconds = std::clamp(seconds, 0., wait);
            stocks[lot.regular] += (wait - seconds) * lot.regular_rate;
            stocks[lot.alternate] += seconds * lot.alternate_rate;
        }
        for (int j = 0; j <= n_resources; ++j)
            stocks[j] += wait * flow[j];
        if (i < length) {
            for (int j = 0; j < n_resources; ++j) {
                const double cost = actions[order[i]].cost[j];
                if (stocks[j] + std::max(1e-6, cost * 1e-9) < cost)
                    return INF;
                stocks[j] = std::max(0., stocks[j] - cost);
            }
            std::copy(stocks, stocks + 5, frames[i + 1].stock);
        }
    }
    return (goal == INF || stocks[n_resources] >= goal - std::max(1e-6, goal * 1e-9)) ? finish : INF;
}

} // namespace idle_events
