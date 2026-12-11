#include "idle_events/model.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <numeric>
#include <random>

namespace idle_events {

double Model::stochastic(const Frame *start, const uint8_t *order, int length, double goal,
                         double horizon, double temperature, double guide_bias, int has_guide,
                         const double *draws, Frame *output, int64_t *counts) const {
    Frame s = *start;
    double best = INF;
    int draw = 0;
    for (int step = 0; step <= MAX_ACTIONS; ++step) {
        double r[5];
        rates(s, r);
        double finish = finish_without_purchases(s, r, goal, horizon);
        if (finish < best) {
            best = finish;
            *output = s;
        }
        Frame choices[MAX_ACTIONS];
        int size = 0, earliest = 0;
        for (int k = 0; k < length; ++k) {
            int id = order[k];
            Frame child;
            if (!legal(s, id) || !buy(s, id, r, horizon, child) || dead(child, goal))
                continue;
            choices[size] = child;
            if (child.time < choices[earliest].time)
                earliest = size;
            ++size;
        }
        if (!size)
            return best;
        int chosen = 0;
        if (temperature == 0.)
            chosen = earliest;
        else if (!(has_guide && draws[draw++] < guide_bias)) {
            double cumulative[MAX_ACTIONS], total = 0.;
            for (int k = 0; k < size; ++k)
                cumulative[k] = total +=
                    std::exp(-(choices[k].time - choices[earliest].time) / temperature);
            double target = draws[draw++] * total;
            while (chosen < size - 1 && target >= cumulative[chosen])
                ++chosen;
        }
        ++counts[1];
        counts[0] += chosen != 0;
        if (best < INF && best <= choices[chosen].time)
            return best;
        s = choices[chosen];
    }
    return best;
}

std::pair<int, int> Relocations::operator[](int index) const {
    for (int i = 0; i < positions; ++i) {
        int before = i - left[i], after = right[i] - i;
        if (index < before)
            return {i, i - 1 - index};
        index -= before;
        if (index < after)
            return {i, i + 1 + index};
        index -= after;
    }
    return {-1, -1};
}

Relocations Model::shifts(const std::vector<uint8_t> &order) const {
    Relocations result;
    result.positions = int(order.size());
    for (int i = 0; i < int(order.size()); ++i) {
        result.left[i] = result.right[i] = i;
        const auto &a = actions[order[i]];
        for (int j = i - 1; j >= 0; --j) {
            const auto &b = actions[order[j]];
            if ((a.slot == b.slot) ||
                (a.slot < n_champions && a.level == 0 && b.slot < a.slot && b.level == 0))
                break;
            result.left[i] = j;
            ++result.count;
        }
        for (int j = i + 1; j < int(order.size()); ++j) {
            const auto &b = actions[order[j]];
            if ((a.slot == b.slot) || (a.slot < n_champions && a.level == 0 &&
                                       b.slot < n_champions && b.level == 0 && a.slot < b.slot))
                break;
            result.right[i] = j;
            ++result.count;
        }
    }
    return result;
}

static void relocate(std::vector<uint8_t> &order, int i, int j) {
    if (i < j)
        std::rotate(order.begin() + i, order.begin() + i + 1, order.begin() + j + 1);
    else if (j < i)
        std::rotate(order.begin() + j, order.begin() + i, order.begin() + i + 1);
}

double Model::utility(const Frame &before, const Frame &after, const double *old,
                      const double *next, const double *weights) const {
    double economy = 0., risk = 0.;
    for (int j = 0; j < n_resources; ++j) {
        double floor = std::max(1e-6, gross_cap[j] * .0001);
        economy += std::log((std::max(0., next[j]) + floor) / (std::max(0., old[j]) + floor));
        risk += std::log1p(3600. * std::max(0., -next[j]) / (after.stock[j] + 1.));
    }
    double floor = std::max(1e-6, cap_damage * .0001);
    double damage = std::log((next[n_resources] + floor) / (old[n_resources] + floor));
    return weights[0] * economy + weights[1] * damage -
           weights[2] * std::log1p((after.time - before.time) / 300.) - weights[3] * risk;
}

double Model::construct(const Frame *start, double goal, const double *weights, const double *bias,
                        const double *draws, Frame *output, int64_t *counts) const {
    Frame s = *start;
    double best = INF;
    int step = 0;
    // Capped family levels bound purchases; also evaluate the final prefix.
    while (true) {
        double old[5];
        rates(s, old);
        double finish = finish_without_purchases(s, old, goal, INF);
        if (finish < best) {
            best = finish;
            *output = s;
        }
        Frame choices[MAX_SLOTS];
        double scores[MAX_SLOTS];
        int size = 0;
        const double *phase_bias =
            bias ? bias + std::min(2, int(std::max(0., s.time) / 86400.)) * n_actions : nullptr;
        for (int id = 0; id < n_actions; ++id) {
            Frame child;
            if (!legal(s, id) || !buy(s, id, old, INF, child) || dead(child, goal))
                continue;
            double next[5];
            rates(child, next);
            choices[size] = child;
            double score = utility(s, child, old, next, weights);
            if (phase_bias)
                score += phase_bias[id];
            scores[size++] = score;
        }
        if (!size)
            return best;
        int chosen = int(std::max_element(scores, scores + size) - scores);
        if (weights[4] > 0.) {
            double max = scores[chosen], total = 0.;
            for (int i = 0; i < size; ++i)
                total += (scores[i] = std::exp((scores[i] - max) / weights[4]));
            double target = draws[step] * total;
            chosen = 0;
            while (chosen < size - 1 && target >= scores[chosen])
                target -= scores[chosen++];
        }
        ++counts[0];
        ++step;
        if (best <= choices[chosen].time)
            return best;
        s = choices[chosen];
    }
}

double Model::improve(const Frame *start, uint8_t *order, int length, double goal, int seed,
                      int max_evals, double seconds, const SearchOptions &options, Frame *output,
                      int64_t *counts) const {
    std::mt19937 rng(seed);
    auto began = std::chrono::steady_clock::now();
    std::vector<uint8_t> current(order, order + length), cached;
    std::vector<Frame> states;
    std::vector<int> best_indices;
    std::vector<double> finishes;
    double best = INF;
    int64_t evaluations = 0, hits = 0, accepted = 0;
    auto evaluate_cached = [&](const std::vector<uint8_t> &trial) {
        int common = 0;
        while (common < int(cached.size()) && common < int(trial.size()) &&
               cached[common] == trial[common])
            ++common;
        common = std::min(common, int(states.size()) - 1);
        Frame state = common >= 0 ? states[common] : *start, witness{};
        double value = common >= 0 ? finishes[common] : INF;
        // Reference a cached state rather than copy a witness at every prefix.
        int best_index = common >= 0 ? best_indices[common] : 0;
        if (common >= 0) {
            witness = states[best_index];
            hits += common;
        }
        int retained = common + 1;
        common = std::max(0, common);
        states.resize(retained);
        best_indices.resize(retained);
        finishes.resize(retained);
        auto remember = [&]() {
            states.push_back(state);
            best_indices.push_back(best_index);
            finishes.push_back(value);
        };
        double r[5];
        if (states.empty() || common < int(trial.size()))
            rates(state, r);
        if (states.empty()) {
            value = finish_without_purchases(state, r, goal, INF);
            witness = state;
            remember();
        }
        for (int i = common; i < int(trial.size()); ++i) {
            Frame child;
            if (!legal(state, trial[i]) || !buy(state, trial[i], r, INF, child))
                break;
            if (child.time >= value)
                break;
            state = child;
            rates(state, r);
            double finish = finish_without_purchases(state, r, goal, INF);
            if (finish < value) {
                value = finish;
                witness = state;
                best_index = int(states.size());
            }
            remember();
        }
        cached = trial;
        ++evaluations;
        if (value < best - 1e-7) {
            best = value;
            *output = witness;
        }
        return value < INF ? value : 1e10 + (construction_draw_count() - state.depth) * 1e5;
    };
    auto expired = [&]() {
        return evaluations >= max_evals ||
               (seconds != INF &&
                std::chrono::duration<double>(std::chrono::steady_clock::now() - began).count() >=
                    seconds);
    };
    double score = evaluate_cached(current);
    auto valid_order = [&](const std::vector<uint8_t> &trial) {
        Frame state = *start;
        for (int id : trial) {
            if (!legal(state, id))
                return false;
            ++state.levels[actions[id].slot];
        }
        return true;
    };
    while (!expired()) {
        auto trial = current;
        auto moves = shifts(trial);
        if (moves.empty())
            break;
        int kind = rng() % 8;
        if (options.mutation == 1)
            kind = 3;
        int operation = kind == 0 ? 1 : kind == 1 ? 2 : kind == 2 ? 3 : 0;
        if (options.mutation == 2)
            operation = 2;
        ++counts[6 + operation];
        if (options.mutation == 2 && trial.size() >= 2) {
            int count = std::min(int(trial.size()), 2 + int(rng() % 5));
            std::vector<int> indices(trial.size());
            std::iota(indices.begin(), indices.end(), 0);
            for (int k = 0; k < count; ++k)
                std::swap(indices[k], indices[k + rng() % (indices.size() - k)]);
            auto value = trial[indices[0]];
            for (int k = 0; k < count - 1; ++k)
                trial[indices[k]] = trial[indices[k + 1]];
            trial[indices[count - 1]] = value;
            if (!valid_order(trial))
                trial = current;
        } else if ((kind == 0 || kind == 1) && trial.size() >= 3) {
            int a = rng() % trial.size(), b = rng() % trial.size(), c = rng() % trial.size();
            if (kind == 0)
                std::swap(trial[a], trial[b]);
            else {
                auto v = trial[a];
                trial[a] = trial[b];
                trial[b] = trial[c];
                trial[c] = v;
            }
            if (!valid_order(trial))
                trial = current;
        } else {
            int count = 1 + (kind == 2 ? 2 + rng() % 5 : 0);
            for (int k = 0; k < count; ++k) {
                if (k)
                    moves = shifts(trial);
                if (moves.empty())
                    break;
                auto m = moves[rng() % moves.size()];
                relocate(trial, m.first, m.second);
            }
        }
        counts[4] += trial == current;
        double candidate = evaluate_cached(trial);
        if (candidate < score - 1e-7) {
            ++counts[5];
            ++counts[10 + operation];
        }
        // Annealing may accept worse scores; greedy acceptance never does.
        double heat =
            options.cold + (options.hot - options.cold) *
                               (1. - std::min(1., double(evaluations) / std::max(1, max_evals)));
        double draw = double(rng()) / (double(rng.max()) + 1.);
        if (candidate <= score || (options.acceptance == 0 &&
                                   draw < std::exp(std::min(0., (score - candidate) / heat)))) {
            counts[3] += candidate > score;
            current = std::move(trial);
            score = candidate;
            ++accepted;
        }
    }
    // Return the final walk in order and the best concrete witness in output.
    std::copy(current.begin(), current.end(), order);
    counts[0] = evaluations;
    counts[1] = hits;
    counts[2] = accepted;
    return best;
}
} // namespace idle_events
