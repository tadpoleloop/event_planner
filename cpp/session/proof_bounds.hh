#pragma once

#include "idle_events/model.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>

namespace idle_events {
class ProofBounds {
  public:
    explicit ProofBounds(const Model &model)
        : champions_(model.champion_count()), resources_(model.resource_count()),
          roundoff_(4096 * std::numeric_limits<double>::epsilon()),
          inventory_clamp_((model.action_count() + 1) * 1e-7) {
        Frame isolated{};
        for (int slot = champions_; slot < champions_ + resources_ + 2; ++slot)
            isolated.levels[slot] = static_cast<uint8_t>(model.level_cap(slot));
        for (int id = 0; id < model.action_count(); ++id)
            for (int resource = 0; resource < resources_; ++resource)
                safe_costs_ &= std::isfinite(model.action_cost(id, resource)) &&
                               model.action_cost(id, resource) >= 0.;
        int action = 0;
        for (int c = 0; c < champions_; ++c) {
            cap_[c] = model.level_cap(c);
            std::array<double, 5> maximum{};
            for (int level = 1; level <= cap_[c]; ++level) {
                isolated.levels[c] = static_cast<uint8_t>(level);
                std::array<double, 5> flow{};
                model.rates(isolated, flow.data());
                for (int j = 0; j <= resources_; ++j) {
                    finite_rates_ &= std::isfinite(flow[j]);
                    maximum[j] = std::max(maximum[j], flow[j]);
                }
                damage_[c][level] = std::max(0., flow[resources_]);
                for (int j = 0; j < resources_; ++j)
                    cost_[c][level][j] = model.action_cost(action, j);
                ++action;
            }
            isolated.levels[c] = 0;
            // Simultaneous per-champion maxima at max boosts, with upkeep ignored.
            for (int j = 0; j <= resources_; ++j)
                ceiling_[j] = up(ceiling_[j] + maximum[j]);
        }
    }

    bool cannot_improve(const Frame &state, double goal, double cutoff, int mode) const {
        if (!finite_rates_ || !std::isfinite(cutoff) || cutoff < state.time)
            return false;
        // Model time is rounded at every purchase and the coast. Allow more elapsed time.
        const double elapsed = up(up(cutoff - state.time) + roundoff_ * std::max(1., cutoff));
        if (!std::isfinite(elapsed))
            return false;
        const double damage = state.stock[resources_];
        if (too_little(damage + ceiling_[resources_] * elapsed, goal))
            return true;
        if (mode < 2 || !safe_costs_)
            return false;

        std::array<double, 4> wallet{};
        for (int j = 0; j < resources_; ++j) {
            const double available = up(state.stock[j] + up(ceiling_[j] * elapsed));
            // Removing costs/upkeep is optimistic, but the simulator may clamp tiny negatives.
            wallet[j] = up(state.stock[j] + inventory_clamp_ + roundoff_ * (available + 1.));
        }
        double optimistic_damage = damage;
        for (int c = 0; c < champions_; ++c) {
            const int current = state.levels[c];
            double rate = damage_[c][current];
            optimistic_damage = up(optimistic_damage + up(rate * elapsed));
            std::array<double, 4> paid{};
            for (int level = current + 1; level <= cap_[c]; ++level) {
                for (int j = 0; j < resources_; ++j)
                    paid[j] = std::max(0., down(paid[j] + cost_[c][level][j]));
                const double next = damage_[c][level];
                if (next <= rate)
                    continue;
                double gate = 0.;
                for (int j = 0; j < resources_; ++j) {
                    const double deficit = down(paid[j] - wallet[j]);
                    if (deficit > 0.)
                        gate = std::max(gate, down(deficit / ceiling_[j]));
                }
                // Count this gain from its earliest relaxed affordability through the cutoff.
                const double duration = std::max(0., up(elapsed - gate));
                optimistic_damage = up(optimistic_damage + up(up(next - rate) * duration));
                rate = next;
            }
        }
        return too_little(optimistic_damage, goal);
    }

  private:
    static double up(double value) {
        return std::nextafter(value, INF);
    }
    static double down(double value) {
        return std::nextafter(value, -INF);
    }

    bool too_little(double damage, double goal) const {
        // This covers the finite sequence of rounded sums, products and coast division.
        const double upper = up(damage + roundoff_ * (std::max(damage, goal) + 1.));
        return std::isfinite(upper) && upper < goal;
    }

    int champions_, resources_;
    double roundoff_, inventory_clamp_;
    std::array<int, 8> cap_{};
    std::array<double, 5> ceiling_{};
    std::array<std::array<double, 11>, 8> damage_{};
    std::array<std::array<std::array<double, 4>, 11>, 8> cost_{};
    bool finite_rates_ = true;
    bool safe_costs_ = true;
};
} // namespace idle_events
