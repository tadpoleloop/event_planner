#include "idle_events/model.hpp"
#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <stdexcept>

namespace idle_events {
Model::Model(const int *limits, const double *costs, const double *yields, const double *seconds,
             int champions, int resources, bool ads, int gems, const double *alternate,
             const int *flags)
    : ad_speed(ads ? .25 : 0.), gem_level(gems), toggle_model(alternate && flags) {
    if (champions < 1 || champions > 8 || resources < 1 || resources > 4)
        throw std::invalid_argument("Invalid event dimensions");
    if (gems < 0 || gems > 5)
        throw std::invalid_argument("Gem boost level must be between 0 and 5");
    n_champions = champions;
    n_resources = resources;
    n_slots = champions + resources + 2;
    speed_slot = n_slots - 2;
    damage_slot = n_slots - 1;
    if (toggle_model) {
        std::copy(flags, flags + MAX_CHAMPIONS, mode_flags);
        std::memcpy(alternate_revenue, alternate, sizeof(alternate_revenue));
        if (limits[n_slots])
            speed2_slot = n_slots++;
    }
    std::copy(limits, limits + n_slots, caps);
    std::copy(seconds, seconds + 8, duration);
    std::memcpy(revenue, yields, sizeof(revenue));
    int total = 0;
    for (int slot = 0; slot < n_slots; ++slot) {
        if (caps[slot] < 0 || caps[slot] > 10)
            throw std::invalid_argument("Invalid level cap");
        total += caps[slot];
    }
    if (total > MAX_ACTIONS)
        throw std::invalid_argument("Too many purchases");
    for (int i = 0; i < n_champions; ++i)
        if (!std::isfinite(duration[i]) || duration[i] <= 0)
            throw std::invalid_argument("Invalid production duration");
    if (1. - ad_speed - .05 * caps[speed_slot] <= 0)
        throw std::invalid_argument("Invalid speed cap");
    if (toggle_model) {
        unsigned paired = 0;
        for (int i = 0; i < n_champions; ++i) {
            if (mode_flags[i] < 0 || mode_flags[i] > 3 ||
                ((mode_flags[i] & 2) && speed2_slot < 0))
                throw std::invalid_argument("Invalid champion mode");
            unsigned pair = 0;
            for (int level = 1; level <= caps[i]; ++level) {
                unsigned normal = 0, other = 0;
                for (int j = 0; j <= n_resources; ++j) {
                    const double raw = revenue[i][level][j], alt = alternate_revenue[i][level][j];
                    if (!std::isfinite(raw) || !std::isfinite(alt) || raw < 0 || alt < 0)
                        throw std::invalid_argument("Invalid toggle production");
                    if (raw > 0)
                        normal |= 1u << j;
                    if (alt > 0)
                        other |= 1u << j;
                }
                if (!(mode_flags[i] & 1))
                    continue;
                const unsigned damage = 1u << n_resources;
                if (!normal || !other || (normal & (normal - 1)) || (other & (other - 1)) ||
                    (normal & (other | damage)) || (pair && pair != (normal | other)))
                    throw std::invalid_argument("Expected one fixed output per toggle mode");
                pair = normal | other;
            }
            if (!(pair & (1u << n_resources))) {
                if (paired & pair)
                    throw std::invalid_argument("Expected disjoint hybrid currency pairs");
                paired |= pair;
            }
        }
    }
    n_actions = 0;
    for (int slot = 0; slot < n_slots; ++slot)
        for (int level = 0; level < caps[slot]; ++level) {
            auto &action = actions[n_actions++];
            action.slot = slot;
            action.level = level;
            const auto *price = costs + (slot * 11 + level) * 4;
            std::copy(price, price + n_resources, action.cost);
        }
    Frame maximum{};
    for (int i = 0; i < n_slots; ++i)
        maximum.levels[i] = uint8_t(caps[i]);
    double flow[5];
    rates(maximum, flow);
    cap_damage = flow[n_resources];
    std::fill(gross_cap, gross_cap + 4, 0.);
    for (int i = 0; i < n_champions; ++i)
        if (caps[i])
            for (int j = 0; j < n_resources; ++j) {
                double raw = revenue[i][caps[i]][j];
                if (raw > 0)
                    gross_cap[j] += (raw + caps[n_champions + j] + gem_level) / duration[i] /
                                    (1. - ad_speed - .05 * caps[speed_slot]);
            }
    if (toggle_model)
        std::copy(flow, flow + n_resources, gross_cap);
}

void Model::rates(const Frame &s, double *out) const {
    if (toggle_model) {
        for (const auto &lot : hybrid_rates(s, out)) {
            out[lot.regular] += lot.regular_rate;
            out[lot.alternate] += lot.alternate_rate;
        }
        return;
    }
    std::fill(out, out + n_resources + 1, 0.);
    const double cycle = 1. - (.05 * s.levels[speed_slot] + ad_speed);
    for (int i = 0; i < n_champions; ++i)
        if (s.levels[i]) {
            const auto *r = revenue[i][s.levels[i]];
            const double factor = 1. / duration[i] / cycle;
            for (int j = 0; j < n_resources + 1; ++j) {
                double value = r[j];
                if (j < n_resources && value > 0)
                    value += s.levels[n_champions + j] + gem_level;
                out[j] += value * factor;
            }
        }
    out[n_resources] *= 1. + .25 * s.levels[damage_slot];
}

bool Model::legal(const Frame &s, int id) const {
    if (id < 0 || id >= n_actions)
        return false;
    const auto &a = actions[id];
    if (s.levels[a.slot] != a.level || a.level >= caps[a.slot])
        return false;
    if (a.slot < n_champions && a.level == 0)
        for (int i = 0; i < a.slot; ++i)
            if (!s.levels[i])
                return false;
    return true;
}

double Model::finish_without_purchases(const Frame &s, const double *r, double goal, double horizon) const {
    if (s.stock[n_resources] >= goal)
        return s.time <= horizon ? s.time : INF;
    if (toggle_model)
        return finish_hybrid(s, r[n_resources], goal, horizon);
    if (r[n_resources] <= 0)
        return INF;
    const double wait = std::max(0., (goal - s.stock[n_resources]) / r[n_resources]);
    if (s.time + wait > horizon)
        return INF;
    for (int j = 0; j < n_resources; ++j)
        if (s.stock[j] + r[j] * wait < -1e-7)
            return INF;
    return s.time + wait;
}

bool Model::dead(const Frame &s, double goal) const {
    if (toggle_model)
        return false;
    if (s.stock[n_resources] >= goal)
        return false;
    double r[5];
    rates(s, r);
    bool blocked = false;
    for (int j = 0; j < n_resources; ++j)
        blocked |= s.stock[j] == 0 && r[j] < 0;
    if (!blocked)
        return false;
    for (int id = 0; id < n_actions; ++id)
        if (legal(s, id)) {
            bool instant = true;
            for (int j = 0; j < n_resources; ++j)
                instant &= s.stock[j] >= actions[id].cost[j];
            if (instant)
                return false;
        }
    return true;
}

bool Model::valid(const Frame &state) const {
    if (!std::isfinite(state.time) || state.time < 0 || state.depth < 0 || state.depth > MAX_ACTIONS)
        return false;
    for (int i = 0; i < n_slots; ++i)
        if (state.levels[i] > caps[i])
            return false;
    bool locked = false;
    for (int i = 0; i < n_champions; ++i) {
        if (locked && state.levels[i])
            return false;
        locked |= state.levels[i] == 0;
    }
    for (int i = 0; i < n_resources + 1; ++i)
        if (!std::isfinite(state.stock[i]) || state.stock[i] < 0)
            return false;
    for (int i = 0; i < state.depth; ++i)
        if (state.moves[i] >= n_actions)
            return false;
    return true;
}

bool Model::buy_at(const Frame &s, int id, const double *r, double horizon, double not_before,
                   Frame &out) const {
    if (toggle_model)
        return buy_hybrid(s, id, horizon, not_before, out);
    const auto &a = actions[id];
    double wait = 0.;
    for (int j = 0; j < n_resources; ++j)
        if (a.cost[j] > s.stock[j]) {
            if (r[j] <= 0)
                return false;
            wait = std::max(wait, (a.cost[j] - s.stock[j]) / r[j]);
        }
    wait = std::max(wait, not_before - s.time);
    if (s.time + wait > horizon)
        return false;
    out = s;
    out.time += wait;
    for (int j = 0; j < n_resources; ++j) {
        out.stock[j] = s.stock[j] + r[j] * wait - a.cost[j];
        if (out.stock[j] < -1e-7)
            return false;
        out.stock[j] = std::max(0., out.stock[j]);
    }
    out.stock[n_resources] += r[n_resources] * wait;
    ++out.levels[a.slot];
    if (out.depth >= MAX_ACTIONS)
        return false;
    out.moves[out.depth++] = uint8_t(id);
    return true;
}

bool Model::buy(const Frame &state, int id, const double *flow, double horizon, Frame &out) const {
    return buy_at(state, id, flow, horizon, 0., out);
}

double Model::replay(Frame state, const uint8_t *order, int length, const double *not_before,
                     double goal, Frame &output) const {
    if (state.stock[n_resources] >= goal) {
        output = state;
        return state.time;
    }
    double best = INF;
    for (int i = 0; i <= length; ++i) {
        double flow[5];
        rates(state, flow);
        double finish = finish_without_purchases(state, flow, goal, INF);
        if (finish < best) {
            best = finish;
            output = state;
        }
        if (i == length)
            return best;
        Frame next;
        if (order[i] >= n_actions || !legal(state, order[i]) ||
            !buy_at(state, order[i], flow, INF, not_before ? not_before[i] : 0., next))
            return best;
        if (next.time >= best)
            return best;
        state = next;
    }
    return best;
}
} // namespace idle_events
