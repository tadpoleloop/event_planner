#pragma once

#include <array>
#include <cstdint>
#include <limits>
#include <memory>
#include <utility>
#include <vector>

namespace idle_events {
inline constexpr double INF = std::numeric_limits<double>::infinity();

inline constexpr int MAX_SLOTS = 15, MAX_ACTIONS = 104, MAX_CHAMPIONS = 8;

struct WireFrame {
    double time, stock[5];
    uint8_t levels[MAX_SLOTS], moves[MAX_ACTIONS];
    int depth;
};

struct HybridLot {
    double seconds, regular_rate, alternate_rate;
    uint8_t regular, alternate, champion, phase;
};

struct TogglePhase {
    double pure[5]{};
    double modes[MAX_CHAMPIONS][2][5]{};
};

struct Frame : WireFrame {
    Frame() : WireFrame{} {}
    explicit Frame(const WireFrame &wire) : WireFrame(wire) {}
    std::shared_ptr<const std::vector<HybridLot>> flex;
};

struct SearchOptions {
    int acceptance, mutation;
    double hot, cold;
};

struct Relocations {
    std::array<int, MAX_ACTIONS> left{}, right{};
    int positions{}, count{};
    bool empty() const {
        return count == 0;
    }
    int size() const {
        return count;
    }
    std::pair<int, int> operator[](int index) const;
};

class Model {
  public:
    Model(const int *limits, const double *costs, const double *yields, const double *seconds,
          int champions, int resources, bool ads = true, int gems = 0,
          const double *alternate = nullptr, const int *flags = nullptr);
    bool has_toggles() const { return toggle_model; }
    int slot_count() const { return n_slots; }
    double toggle_trace(Frame state, const uint8_t *order, int length, double goal,
                        WireFrame *frames, double *alternate_seconds) const;
    bool toggle_phases(Frame state, const uint8_t *order, int length, TogglePhase *phases) const;
    void rates(const Frame &state, double *output) const;
    int action_count() const {
        return n_actions;
    }
    int construction_draw_count() const {
        // Keep historical RNG consumption for existing fixed-event sessions.
        return toggle_model ? MAX_ACTIONS : (n_actions > 96 ? n_actions : 96);
    }
    int champion_count() const {
        return n_champions;
    }
    int resource_count() const {
        return n_resources;
    }
    double action_cost(int id, int resource) const {
        return actions[id].cost[resource];
    }
    int action_slot(int id) const {
        return actions[id].slot;
    }
    int action_level(int id) const {
        return actions[id].level;
    }
    int level_cap(int slot) const {
        return caps[slot];
    }
    bool valid(const Frame &state) const;
    bool legal(const Frame &state, int id) const;
    bool buy(const Frame &state, int id, const double *flow, double horizon, Frame &output) const;
    bool buy_at(const Frame &state, int id, const double *flow, double horizon, double not_before,
                Frame &output) const;
    double finish_without_purchases(const Frame &state, const double *flow, double goal, double horizon) const;
    double replay(Frame state, const uint8_t *order, int length, const double *not_before,
                  double goal, Frame &output) const;
    double stochastic(const Frame *start, const uint8_t *order, int length, double goal,
                      double horizon, double temperature, double guide_bias, int has_guide,
                      const double *draws, Frame *output, int64_t *counts) const;
    double construct(const Frame *start, double goal, const double *weights, const double *bias,
                     const double *draws, Frame *output, int64_t *counts) const;
    double improve(const Frame *start, uint8_t *order, int length, double goal, int seed,
                   int max_evals, double seconds, const SearchOptions &options, Frame *output,
                   int64_t *counts) const;

  private:
    struct Action {
        int slot, level;
        double cost[4];
    };
    int caps[MAX_SLOTS]{}, n_actions{}, n_champions{}, n_resources{}, n_slots{}, speed_slot{},
        damage_slot{}, speed2_slot = -1, mode_flags[MAX_CHAMPIONS]{};
    double ad_speed;
    int gem_level;
    bool toggle_model;
    double revenue[8][11][5]{}, alternate_revenue[8][11][5]{}, duration[8]{}, cap_damage{}, gross_cap[4]{};
    Action actions[MAX_ACTIONS]{};
    struct HybridRates {
        std::array<HybridLot, MAX_CHAMPIONS> lots{};
        size_t count = 0;
        const HybridLot *begin() const { return lots.data(); }
        const HybridLot *end() const { return begin() + count; }
    };
    HybridRates hybrid_rates(const Frame &state, double *pure) const;
    bool buy_hybrid(const Frame &state, int id, double horizon, double not_before,
                    Frame &out, double *alternate_seconds = nullptr) const;
    double finish_hybrid(const Frame &state, double damage_rate, double goal, double horizon) const;
    bool dead(const Frame &state, double goal) const;
    Relocations shifts(const std::vector<uint8_t> &order) const;
    double utility(const Frame &before, const Frame &after, const double *old, const double *next,
                   const double *weights) const;
};
} // namespace idle_events
