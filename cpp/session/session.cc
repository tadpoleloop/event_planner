#include "idle_events/model.hpp"
#include "proof_bounds.hh"
#include "dominance.hh"
#include "least_grafts.hh"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <map>
#include <optional>
#include <random>
#include <sstream>
#include <cstring>
#include <type_traits>
#include <stdexcept>
#include <string>
#include <vector>

#if defined(__EMSCRIPTEN__)
#include <emscripten/emscripten.h>
#define API extern "C" EMSCRIPTEN_KEEPALIVE
#elif defined(_WIN32)
#define API extern "C" __declspec(dllexport)
#else
#define API extern "C" __attribute__((visibility("default")))
#endif

namespace {
using idle_events::Frame;
using idle_events::WireFrame;
using idle_events::MAX_SLOTS;
using idle_events::INF;
using idle_events::Model;
using idle_events::SearchOptions;

static_assert(offsetof(WireFrame, time) == 0 && offsetof(WireFrame, stock) == 8 &&
              offsetof(WireFrame, levels) == 48 && offsetof(WireFrame, moves) == 63 &&
              offsetof(WireFrame, depth) == 168 && sizeof(WireFrame) == 176);
static_assert(sizeof(int) == 4 && sizeof(SearchOptions) == 24 &&
              offsetof(SearchOptions, hot) == 8 && offsetof(SearchOptions, cold) == 16);

constexpr int order_limit = idle_events::MAX_ACTIONS;
constexpr int archive_limit = 12;
constexpr int signature_size = 8;
constexpr double event_limit = 72 * 3600;
using Order = std::vector<uint8_t>;
using Profile = std::array<double, 5>;

struct Plan {
    Frame end;
    double finish;
};

struct ProofNode {
    Frame state;
    std::array<double, 5> rates{};
    int next = 0;
    bool entered = false;
};

struct GraftGroup {
    std::vector<int> nodes;
    int best = -1;
    std::array<double, 5> rates{};
    bool rates_ready = false;
    std::shared_ptr<const idle_events::TogglePhase> toggle_phase;
};

struct GraftSource {
    int node;
    Plan witness;
};

// Numeric values are part of the checkpoint and browser tree protocol.
enum class Expansion : int {
    leaf = 0, expanded = 1, solved = 2, capacity_blocked = 3,
    suppressed = 4, solved_with_suppression = 5
};

struct TreeNode {
    Frame state;
    int parent;
    std::vector<int> children{};
    Plan best{{}, INF};
    uint32_t visits = 0, batches = 0;
    uint64_t polish_updates = 0;
    Expansion expansion = Expansion::leaf;
    size_t nodes_needed = 0;
    int dominator = -1;
    GraftGroup *grafts = nullptr;
    double selection_finish = INF;
    double reward_sum = 0., momentum = 0.;
    uint64_t momentum_batch = 0;
};

enum class ProofStatus : int { failed = -1, idle = 0, running = 1, exhausted = 2, budget = 3 };

thread_local std::string session_error;

bool starts_with(const Frame &state, const Frame &prefix, int length) {
    return length <= state.depth && std::equal(prefix.moves, prefix.moves + length, state.moves);
}

#include "checkpoint.hh"

class Session {
  public:
    Session(const Model &model, const Frame &start, double goal, uint32_t seed,
            const double *profiles, int profile_count, double restart_probability, int prefix_every,
            int batch_evaluations, const SearchOptions &options, const int *caps, int champions,
            int resources)
        : model_(model), start_(start), goal_(goal), rng_(seed),
          batch_evaluations_(batch_evaluations), options_(options) {
        if (!std::isfinite(goal) || goal <= 0 || !model_.valid(start) ||
            start.time >= event_limit)
            throw std::invalid_argument("Invalid player state or goal");
        if (champions != model_.champion_count() || resources != model_.resource_count() ||
            !std::isfinite(restart_probability) || restart_probability < 0 ||
            restart_probability > 1 || prefix_every < 0 || batch_evaluations < 1 ||
            batch_evaluations > 4096 || profile_count < 1 || profile_count > 16 ||
            options.acceptance < 0 || options.acceptance > 1 || options.mutation < 0 ||
            options.mutation > 2 || !std::isfinite(options.hot) || !std::isfinite(options.cold) ||
            options.cold <= 0 || options.hot < options.cold)
            throw std::invalid_argument("Invalid search settings");
        for (int i = 0; i < profile_count; ++i) {
            Profile profile{};
            for (int k = 0; k < 5; ++k) {
                const double value = profiles[5 * i + k];
                if (!std::isfinite(value) || value < 0 || (k == 4 && value == 0))
                    throw std::invalid_argument("Invalid construction profile");
                profile[k] = value;
            }
            profiles_.push_back(profile);
        }
        configure_actions(caps, champions, resources);
        Frame coast{};
        const double finish = model_.replay(start_, nullptr, 0, nullptr, goal_, coast);
        record(finish, coast);
        complete_on_start_ = start.stock[resources] >= goal;
    }

    int step(int limit) {
        const int batches = std::clamp(limit, 0, 16);
        if (complete_on_start_)
            return 0;
        for (int i = 0; i < batches; ++i) {
            if (tree_.empty())
                throw std::runtime_error("Enable the MCTS coordinator before search");
            if (!polish_tree())
                return i;
            ++batches_;
        }
        return batches;
    }

    double candidate(int index, Frame &out) const {
        if (index == 0 && !tree_.empty()) {
            out = tree_.front().best.end;
            return tree_.front().best.finish;
        }
        if (index < 0 || index >= int(archive_.size()))
            return INF;
        out = archive_[index].end;
        return archive_[index].finish;
    }

    bool enable_tree(int expansion_batches, double visit_bonus, int node_limit, int graft_mode,
                     bool fingerprint_grafts, bool order_grafts_by_count) {
        if (batches_ || !tree_.empty() ||
            graft_mode < 0 || graft_mode > 3 ||
            !set_tree_options(expansion_batches, visit_bonus, node_limit))
            return false;
        graft_mode_ = graft_mode;
        fingerprint_grafts_ = fingerprint_grafts;
        order_grafts_by_count_ = order_grafts_by_count;
        tree_.push_back({start_, -1});
        if (!archive_.empty())
            tree_.front().best = archive_.front();
        refresh_selection(0);
        index_tree_node(0);
        if (complete_on_start_) solve_node(0);
        return true;
    }

    double initializations() const { return static_cast<double>(initializations_); }
    double node_grafts_received(int index) const {
        return index >= 0 && size_t(index) < graft_received_.size() ? double(graft_received_[index]) : 0.;
    }
    bool experimental_policy(int mean_reward, double momentum_weight) {
        if (batches_ || mean_reward < 0 || mean_reward > 1 ||
            !std::isfinite(momentum_weight) || momentum_weight < 0) return false;
        mean_reward_ = mean_reward != 0;
        momentum_weight_ = momentum_weight;
        return true;
    }
    bool dominance_policy(int enabled) {
        if (batches_ || tree_.size() != 1 || (enabled != 0 && enabled != 1)) return false;
        dominance_pruning_ = enabled != 0;
        if (dominance_pruning_ && graft_mode_ < 2) {
            graft_groups_.clear();
            graft_history_.clear();
            graft_received_.clear();
            index_tree_node(0);
        }
        return true;
    }
    void dominance_statistics(int64_t *out) const {
        out[0] = dominance_checks_; out[1] = dominance_comparisons_; out[2] = dominated_nodes_;
    }
    int dominator(int index) const {
        return index >= 0 && index < int(tree_.size()) ? tree_[index].dominator : -1;
    }
    bool reward_statistics(int id, double *out) const {
        if (!out || id < 0 || id >= int(tree_.size())) return false;
        const auto &node = tree_[id];
        out[0] = node.reward_sum;
        out[1] = node.momentum * std::exp2(-double(batches_ - node.momentum_batch) / 128.);
        out[2] = node.visits;
        return true;
    }
    void diagnostics(int64_t *out) const { std::copy(diagnostics_.begin(), diagnostics_.end(), out); }
    void take_rollout_stats(double *out) {
        std::copy(rollout_stats_.begin(), rollout_stats_.end(), out);
        rollout_stats_.fill(0.);
    }

    double graft_attempts() const { return static_cast<double>(graft_attempts_); }
    double graft_improvements() const { return static_cast<double>(graft_improvements_); }
    double broadcast_attempts() const { return static_cast<double>(broadcast_attempts_); }
    double max_broadcast_fanout() const { return static_cast<double>(max_broadcast_fanout_); }
    double graft_repeat_skips() const { return static_cast<double>(graft_repeat_skips_); }
    int expanded_nodes() const { return expanded_nodes_; }
    int node_count() const { return static_cast<int>(tree_.size()); }

    bool update_tree_options(int expansion_batches, double visit_bonus, int node_limit) {
        return !tree_.empty() && set_tree_options(expansion_batches, visit_bonus, node_limit);
    }

    double tree_score(int id) const {
        if (id < 1 || id >= int(tree_.size()))
            return INF;
        const auto &entry = tree_[id];
        return child_score(entry, exploration_for(tree_[entry.parent]));
    }

    double tree_node(int id, uint32_t *info, Frame &prefix, Frame &witness) const {
        if (id < 0 || id >= int(tree_.size())) {
            prefix.depth = -1;
            return INF;
        }
        const auto &node = tree_[id];
        prefix = node.state;
        witness = node.best.end;
        info[0] = node.parent + 1;
        info[1] = node.visits;
        info[2] = node.batches;
        info[3] = static_cast<uint32_t>(node.expansion == Expansion::leaf && node.nodes_needed &&
                          tree_.size() + node.nodes_needed > tree_node_limit_
                              ? Expansion::capacity_blocked : node.expansion);
        info[4] = node.children.size();
        info[5] = node.children.empty() ? 0 : preferred_child(node) + 1;
        std::copy(node.children.begin(), node.children.end(), info + 6);
        return node.best.finish;
    }

    double node_polish_updates(int index) const {
        return index >= 0 && size_t(index) < tree_.size() ? double(tree_[index].polish_updates) : 0.;
    }

    bool seed_plan(const uint8_t *moves, int length, bool polish = false) {
        if (length < 0 || length > order_limit || (length && !moves))
            return false;
        Frame witness{};
        if (length < start_.depth ||
            (start_.depth && !std::equal(start_.moves, start_.moves + start_.depth, moves)))
            return false;
        const double finish = replay_order(moves, length, witness);
        if (!std::isfinite(finish) || witness.depth != length)
            return false;
        record(finish, witness, true, polish);
        if (!tree_.empty())
            credit_tree_plan({witness, finish}, true, nullptr, polish);
        return true;
    }

    int count() const {
        return int(archive_.size());
    }
    double batches() const {
        return static_cast<double>(batches_);
    }
    double evaluations() const {
        return static_cast<double>(evaluations_);
    }

    int remaining_actions() const {
        int remaining = 0;
        for (int slot = 0; slot < model_.slot_count(); ++slot)
            remaining += model_.level_cap(slot) - start_.levels[slot];
        return remaining;
    }

    void start_proof(double limit) {
        if (model_.has_toggles())
            throw std::invalid_argument("Exact verification is unavailable for toggle events");
        if (!std::isfinite(limit) || limit < 1 || limit > 9007199254740991. ||
            std::floor(limit) != limit)
            throw std::invalid_argument("Expected a positive integer proof node budget");
        if (proof_status_ == ProofStatus::exhausted)
            return;
        if (proof_status_ == ProofStatus::idle || proof_status_ == ProofStatus::failed) {
            proof_stack_.clear();
            proof_stack_.reserve(order_limit + 1);
            proof_stack_.push_back({start_});
            proof_nodes_ = 0;
            if (proof_bound_mode_ != 0)
                proof_bounds_.emplace(model_);
        }
        proof_limit_ = static_cast<uint64_t>(limit);
        proof_status_ = proof_nodes_ < proof_limit_ ? ProofStatus::running : ProofStatus::budget;
    }

    int proof_step(int max_nodes) {
        if (proof_status_ != ProofStatus::running || max_nodes <= 0)
            return proof_status();
        try {
            return run_proof(std::min(max_nodes, 512));
        } catch (...) {
            proof_status_ = ProofStatus::failed;
            throw;
        }
    }

    int proof_status() const {
        return static_cast<int>(proof_status_);
    }
    double proof_nodes() const {
        return static_cast<double>(proof_nodes_);
    }

    bool set_proof_bound_mode(int mode) {
        if (mode < 0 || mode > 2 ||
            (mode != proof_bound_mode_ && proof_status_ != ProofStatus::idle))
            return false;
        proof_bound_mode_ = mode;
        return true;
    }

    std::string save_checkpoint() const {
        Session copy = *this;
        std::string bytes;
        copy.checkpoint(bytes, false);
        return bytes;
    }

    void load_checkpoint(const char *data, int length) {
        if (!data || length < 1 || length > 256 * 1024 * 1024 || batches_)
            throw std::runtime_error("Invalid MCTS checkpoint input");
        Session restored = *this;
        std::string bytes(data, length);
        restored.checkpoint(bytes, true);
        *this = std::move(restored);
    }

  private:
    void checkpoint(std::string &bytes, bool restore) {
        if (proof_status_ != ProofStatus::idle)
            throw std::runtime_error("Save search and proof sessions separately");
        Checkpoint io(bytes, restore);
        const bool experimental = mean_reward_ || momentum_weight_ > 0;
        uint32_t version = dominance_pruning_ ? 4 : experimental ? 3 : 2;
        io.value(version);
        std::string expected_binding;
        Checkpoint binding(expected_binding, false);
        std::string source = IDLE_EVENTS_SOURCE_SHA;
        binding.value(source); binding.value(start_); binding.value(goal_);
        binding.value(batch_evaluations_); binding.value(options_.acceptance);
        binding.value(options_.mutation); binding.value(options_.hot); binding.value(options_.cold);
        binding.value(profiles_);
        binding.value(tree_expansion_batches_); binding.value(tree_visit_bonus_);
        uint32_t binding_limit = static_cast<uint32_t>(tree_node_limit_);
        binding.value(binding_limit); binding.value(graft_mode_);
        binding.value(fingerprint_grafts_); binding.value(order_grafts_by_count_);
        if (experimental) { binding.value(mean_reward_); binding.value(momentum_weight_); }
        uint32_t graft_counter_version = 2;
        binding.value(graft_counter_version);
        if (dominance_pruning_) {
            binding.value(dominance_pruning_);
            uint32_t detector_version = 3;
            binding.value(detector_version);
        }
        std::string saved_binding = expected_binding;
        io.value(saved_binding);
        if (saved_binding != expected_binding)
            throw std::runtime_error("Checkpoint source/start/search settings differ");
        if (version != (dominance_pruning_ ? 4u : experimental ? 3u : 2u))
            throw std::runtime_error("Unknown MCTS checkpoint version");
        std::string random;
        if (!restore) { std::ostringstream stream; stream << rng_; random = stream.str(); }
        io.value(random);
        if (restore) {
            std::istringstream stream(random);
            if (!(stream >> rng_)) throw std::runtime_error("Invalid checkpoint RNG");
        }
        io.value(batches_); io.value(evaluations_); io.value(initializations_);
        io.value(diagnostics_); io.value(tree_expansion_batches_); io.value(tree_visit_bonus_);
        uint32_t limit = static_cast<uint32_t>(tree_node_limit_);
        io.value(limit); tree_node_limit_ = limit;
        io.value(expanded_nodes_); io.value(graft_mode_);
        io.value(pending_expansion_);
        io.value(fingerprint_grafts_); io.value(order_grafts_by_count_);
        io.value(graft_attempts_); io.value(graft_improvements_); io.value(broadcast_attempts_);
        io.value(max_broadcast_fanout_); io.value(graft_repeat_skips_);
        io.value(archive_); io.value(tree_);
        if (dominance_pruning_) {
            io.value(dominance_checks_); io.value(dominance_comparisons_); io.value(dominated_nodes_);
            for (auto &node : tree_) io.value(node.dominator);
        }
        if (experimental) for (auto &node : tree_) {
            io.value(node.reward_sum); io.value(node.momentum); io.value(node.momentum_batch);
            if (!std::isfinite(node.reward_sum) || node.reward_sum < 0 ||
                node.reward_sum > node.visits || !std::isfinite(node.momentum) ||
                node.momentum < 0 || node.momentum_batch > batches_)
                throw std::runtime_error("Invalid experimental reward history");
        }
        std::vector<int> donors;
        if (!restore) for (const auto &node : tree_) donors.push_back(node.grafts ? node.grafts->best : -1);
        io.value(donors);
        io.value(graft_history_); io.value(graft_received_);
        if (!restore) return;
        if (pending_expansion_ < -1 || pending_expansion_ >= static_cast<int>(tree_.size()))
            throw std::runtime_error("Invalid pending expansion");
        if (io.offset != bytes.size() || tree_.empty() || archive_.size() > archive_limit ||
            donors.size() != tree_.size() || graft_mode_ < 0 || graft_mode_ > 3 ||
            !set_tree_options(tree_expansion_batches_, tree_visit_bonus_, limit) ||
            (graft_mode_ && fingerprint_grafts_ && graft_history_.size() != tree_.size()) ||
            (graft_received_.size() != tree_.size()) ||
            tree_[0].visits != batches_)
            throw std::runtime_error("Invalid MCTS checkpoint state");
        uint64_t unassigned_grafts = graft_attempts_;
        for (const auto count : graft_received_) {
            if (count > unassigned_grafts) throw std::runtime_error("Invalid checkpoint graft counts");
            unassigned_grafts -= count;
        }
        if (unassigned_grafts) throw std::runtime_error("Incomplete checkpoint graft counts");
        const auto same_frame = [](const Frame &a, const Frame &b) {
            if (a.depth != b.depth || a.time != b.time ||
                !std::equal(a.levels, a.levels + MAX_SLOTS, b.levels) ||
                !std::equal(a.moves, a.moves + a.depth, b.moves)) return false;
            for (int i = 0; i < 5; ++i) if (a.stock[i] != b.stock[i]) return false;
            return true;
        };
        if (!same_frame(tree_[0].state, start_))
            throw std::runtime_error("Checkpoint root differs");
        const auto check_plan = [&](const Plan &plan, const Frame &prefix) {
            if (!std::isfinite(plan.finish)) return;
            if (!starts_with(plan.end, prefix, prefix.depth))
                throw std::runtime_error("Checkpoint witness leaves its prefix");
            Frame replayed;
            const double finish = model_.replay(prefix, plan.end.moves + prefix.depth,
                plan.end.depth - prefix.depth, nullptr, goal_, replayed);
            if (!std::isfinite(finish) || std::abs(finish - plan.finish) > std::max(1e-4, plan.finish * 1e-10))
                throw std::runtime_error("Checkpoint witness failed replay");
        };
        for (const auto &plan : archive_) check_plan(plan, start_);
        graft_groups_.clear();
        // Rebuild pointers without modifying the saved repeat-suppression history.
        auto history = std::move(graft_history_);
        auto received = std::move(graft_received_);
        for (size_t i = 0; i < tree_.size(); ++i) {
            auto &node = tree_[i];
            if (node.expansion < Expansion::leaf || node.expansion > Expansion::solved_with_suppression || node.expansion == Expansion::capacity_blocked ||
                (!dominance_pruning_ && node.expansion > Expansion::solved) ||
                (node.expansion == Expansion::suppressed && (node.dominator < 0 ||
                    node.dominator >= int(tree_.size()) || node.dominator == int(i))))
                throw std::runtime_error("Invalid checkpoint branch status");
            if (node.parent != (i ? node.parent : -1) ||
                (i && (node.parent < 0 || size_t(node.parent) >= i)) || !model_.valid(node.state))
                throw std::runtime_error("Invalid checkpoint tree prefix");
            if (i) {
                const auto &parent = tree_[node.parent].state;
                Frame replayed;
                double rates[5]; model_.rates(parent, rates);
                if (node.state.depth != parent.depth + 1 ||
                    !starts_with(node.state, parent, parent.depth) ||
                    !model_.legal(parent, node.state.moves[parent.depth]) ||
                    !model_.buy(parent, node.state.moves[parent.depth], rates, INF, replayed) ||
                    !same_frame(replayed, node.state))
                    throw std::runtime_error("Checkpoint prefix failed replay");
            }
            check_plan(node.best, node.state);
            uint64_t visits = node.batches;
            for (int child : node.children) {
                if (child <= int(i) || size_t(child) >= tree_.size() || tree_[child].parent != int(i))
                    throw std::runtime_error("Invalid checkpoint child");
                visits += tree_[child].visits;
            }
            if (visits != node.visits) throw std::runtime_error("Invalid checkpoint visits");
            node.grafts = nullptr;
            index_tree_node(static_cast<int>(i));
        }
        for (size_t i = 0; i < tree_.size(); ++i) {
            if (!tree_[i].grafts) continue;
            const int donor = donors[i];
            if (donor < -1 || donor >= int(tree_.size()) ||
                (donor >= 0 && tree_[donor].grafts != tree_[i].grafts))
                throw std::runtime_error("Invalid checkpoint graft donor");
            tree_[i].grafts->best = donor;
            const auto &node = tree_[i];
            if (node.expansion == Expansion::suppressed) {
                const auto &a = tree_[node.dominator].state;
                const auto &b = node.state;
                if (a.time > b.time || !std::equal(a.levels, a.levels + MAX_SLOTS, b.levels))
                    throw std::runtime_error("Invalid checkpoint dominance witness");
                double rates[5]; model_.rates(a, rates);
                idle_events::TogglePhase phase{};
                if (model_.has_toggles()) model_.toggle_phases(a,nullptr,0,&phase);
                if (!(model_.has_toggles()
                    ? dominates_hybrid_same_upgrades(a,b,phase,model_.resource_count(),node.dominator,int(i),dominance_scratch_)
                    : dominates_same_upgrades(a,b,rates,model_.resource_count(),node.dominator,int(i))))
                    throw std::runtime_error("Invalid checkpoint dominance inventory or tie");
            }
        }
        for (int i = int(tree_.size()) - 1; i >= 0; --i) refresh_selection(i);
        graft_history_ = std::move(history);
        graft_received_ = std::move(received);
    }

    double replay_order(const uint8_t *moves, int length, Frame &out) const {
        return model_.replay(start_, moves ? moves + start_.depth : nullptr,
                             length - start_.depth, nullptr, goal_, out);
    }

    void configure_actions(const int *caps, int champions, int resources) {
        const int speed = champions + resources;
        for (int slot = 0; slot < model_.slot_count(); ++slot) {
            if (caps[slot] < 1 || caps[slot] != model_.level_cap(slot))
                throw std::invalid_argument("Search caps do not match event rules");
        }
        // Match the token order used to complete and explore purchase orders.
        const auto append = [&](int slot) {
            for (int id = 0; id < model_.action_count(); ++id)
                if (model_.action_slot(id) == slot)
                    tokens_.push_back(static_cast<uint8_t>(id));
        };
        for (int slot = 0; slot < champions; ++slot)
            append(slot);
        append(speed + 1);
        for (int slot = champions; slot < speed; ++slot)
            append(slot);
        append(speed);
        if (model_.slot_count() > speed + 2)
            append(speed + 2);
    }

    double uniform() {
        // Specify draws explicitly so native and WASM use the shipped WASM stream.
        const double low = rng_(), high = rng_();
        return (low + high * 4294967296.) / 18446744073709551616.;
    }

    int choose(int count) {
        if (count == 1) return 0;
        uint32_t mask = 1;
        while (mask < static_cast<uint32_t>(count - 1)) mask = (mask << 1) | 1;
        uint32_t draw;
        do { draw = rng_() & mask; } while (draw >= static_cast<uint32_t>(count));
        return static_cast<int>(draw);
    }

    void record(double finish, const Frame &end, bool proof = false, bool polish = false) {
        if (!std::isfinite(finish))
            return;
        const double epsilon = proof ? 0. : 1e-7;
        const auto matching = [&](const Frame &candidate) {
            const int length = std::min(candidate.depth, start_.depth + signature_size);
            return std::find_if(archive_.begin(), archive_.end(), [&](const Plan &p) {
                return length == std::min(p.end.depth, start_.depth + signature_size) &&
                       starts_with(p.end, candidate, length);
            });
        };
        auto entry = matching(end);
        if (entry != archive_.end() && entry->finish <= finish + epsilon)
            return;
        if (entry == archive_.end() && archive_.size() == archive_limit &&
            archive_.back().finish <= finish + epsilon)
            return;
        Frame checked{};
        const double replayed =
            replay_order(end.moves, end.depth, checked);
        const double replay_tolerance = proof ? 0. : std::max(1e-4, finish * 1e-10);
        if (!std::isfinite(replayed) || replayed - finish > replay_tolerance)
            throw std::runtime_error("Search witness failed replay");
        if (proof && !tree_.empty()) credit_tree_plan({checked, replayed}, true, nullptr, polish);
        entry = matching(checked);
        if (entry != archive_.end()) {
            if (entry->finish <= replayed + epsilon)
                return;
            archive_.erase(entry);
        }
        auto position =
            std::upper_bound(archive_.begin(), archive_.end(), replayed,
                             [](double value, const Plan &p) { return value < p.finish; });
        archive_.insert(position, Plan{checked, replayed});
        if (archive_.size() > archive_limit)
            archive_.pop_back();
    }

    double best_finish() const {
        return archive_.empty() ? INF : archive_.front().finish;
    }

    int run_proof(int max_nodes) {
        int count = 0;
        while (!proof_stack_.empty()) {
            auto &node = proof_stack_.back();
            if (!node.entered) {
                if (proof_nodes_ == proof_limit_) {
                    proof_status_ = ProofStatus::budget;
                    return proof_status();
                }
                if (count == max_nodes)
                    return proof_status();
                ++count;
                ++proof_nodes_;
                node.entered = true;
                model_.rates(node.state, node.rates.data());
                const double finish = model_.finish_without_purchases(node.state, node.rates.data(), goal_, INF);
                if (finish < best_finish())
                    record(finish, node.state, true);
                if (proof_bounds_ && proof_bounds_->cannot_improve(node.state, goal_, best_finish(),
                                                                   proof_bound_mode_)) {
                    proof_stack_.pop_back();
                    continue;
                }
            }
            // An ASAP continuation cannot finish before its current event time.
            const double cutoff = best_finish();
            if (node.state.time >= cutoff || node.next == model_.action_count()) {
                proof_stack_.pop_back();
                continue;
            }
            const int id = node.next++;
            Frame child;
            if (!model_.legal(node.state, id) ||
                !model_.buy(node.state, id, node.rates.data(), cutoff, child))
                continue;
            if (!model_.valid(child))
                throw std::runtime_error("ASAP proof reached an invalid numerical state");
            if (child.time < cutoff)
                proof_stack_.push_back({child});
        }
        proof_status_ = ProofStatus::exhausted;
        return proof_status();
    }

    Plan construct_plan(const Frame &start) {
        auto profile = profiles_[choose(int(profiles_.size()))];
        for (double &w : profile)
            w *= .75 + .6 * uniform();
        std::array<double, order_limit> draws{};
        for (int i = 0; i < model_.construction_draw_count(); ++i)
            draws[i] = uniform();
        Frame result{};
        int64_t attempts = 0;
        const double finish = model_.construct(&start, goal_, profile.data(), nullptr,
                                               draws.data(), &result, &attempts);
        ++initializations_;
        return {result, finish};
    }

    void refresh_selection(int index) {
        auto &node = tree_[index];
        node.selection_finish = INF;
        if (inactive(node)) return;
        if (node.children.empty()) {
            node.selection_finish = node.best.finish;
            return;
        }
        for (int child : node.children)
            node.selection_finish = std::min(node.selection_finish, tree_[child].selection_finish);
    }

    void refresh_selection_path(int index) {
        for (; index >= 0; index = tree_[index].parent) refresh_selection(index);
    }

    void solve_node(int index) {
        auto &node = tree_[index];
        const bool pruned = std::any_of(node.children.begin(), node.children.end(),
            [&](int child) { return tree_[child].expansion >= Expansion::suppressed; });
        double rates[5];
        model_.rates(node.state, rates);
        Plan best{node.state, node.state.stock[model_.resource_count()] >= goal_ ?
            node.state.time : model_.finish_without_purchases(node.state, rates, goal_, INF)};
        for (int child : node.children)
            if (tree_[child].best.finish < best.finish) best = tree_[child].best;
        if (pruned && node.best.finish < best.finish) best = node.best;
        node.best = best;
        update_donor(index);
        score_tree_plan(index, best);
        node.expansion = pruned ? Expansion::solved_with_suppression : Expansion::solved;
        refresh_selection_path(index);
        // Every child competes with stopping purchases and coasting at the parent.
        const int parent = node.parent;
        if (parent >= 0 && tree_[parent].expansion == Expansion::expanded &&
            std::all_of(tree_[parent].children.begin(), tree_[parent].children.end(),
                        [&](int child) { return inactive(tree_[child]); }))
            solve_node(parent);
    }

    static bool inactive(const TreeNode &node) {
        return node.expansion == Expansion::solved || node.expansion >= Expansion::suppressed;
    }

    bool dominance_witness(int index) const {
        for (int p = index; p >= 0; p = tree_[p].parent)
            if (tree_[p].expansion >= Expansion::suppressed) return false;
        return true;
    }

    void suppress_node(int index, int witness) {
        // Solved states already receive no work; preserve their exhaustive status.
        if (inactive(tree_[index])) return;
        tree_[index].dominator = witness;
        tree_[index].expansion = Expansion::suppressed;
        ++dominated_nodes_;
        refresh_selection_path(index);
        const int parent = tree_[index].parent;
        if (parent >= 0 && tree_[parent].expansion == Expansion::expanded &&
            std::all_of(tree_[parent].children.begin(), tree_[parent].children.end(),
                        [&](int child) { return inactive(tree_[child]); })) solve_node(parent);
    }

    void check_created_dominance(int index) {
        if (!dominance_pruning_ || !index || !dominance_witness(index)) return;
        ++dominance_checks_;
        auto &node = tree_[index];
        auto &group = *node.grafts;
        if (!group.rates_ready) {
            if (model_.has_toggles()) {
                auto phase = std::make_shared<idle_events::TogglePhase>();
                model_.toggle_phases(node.state,nullptr,0,phase.get());
                group.toggle_phase = std::move(phase);
            }
            else model_.rates(node.state, group.rates.data());
            group.rates_ready = true;
        }
        for (int other : group.nodes) {
            // Every unordered pair is considered once, at its newer node's creation.
            if (other >= index || !dominance_witness(other)) continue;
            ++dominance_comparisons_;
            const auto contains = [&](int a, int b) {
                return model_.has_toggles()
                    ? contains_hybrid_inventory(tree_[a].state,tree_[b].state,*group.toggle_phase,
                        model_.resource_count(),dominance_scratch_)
                    : contains_fixed_inventory(tree_[a].state,tree_[b].state,group.rates.data(),
                        model_.resource_count());
            };
            const bool older_covers = contains(other,index);
            const bool newer_covers = contains(index,other);
            // Mutual coverage retains the older ID; one-way coverage ignores ID.
            if (older_covers) {
                suppress_node(index,other);
                return;
            }
            if (newer_covers) suppress_node(other,index);
        }
    }

    template <class Visit> void visit_successors(const Frame &state, Visit visit) const {
        double rates[5];
        model_.rates(state, rates);
        const double cutoff = model_.finish_without_purchases(state, rates, goal_, INF);
        for (int id : tokens_) {
            Frame child;
            if (model_.legal(state, id) &&
                model_.buy(state, id, rates, cutoff, child) && child.time < cutoff)
                visit(child);
        }
    }

    void check_terminal(int index) {
        auto &node = tree_[index];
        if (node.expansion != Expansion::leaf || node.nodes_needed) return;
        if (node.state.stock[model_.resource_count()] >= goal_) {
            solve_node(index);
            return;
        }
        visit_successors(node.state, [&](const Frame &) { ++node.nodes_needed; });
        if (!node.nodes_needed) solve_node(index);
    }

    void expand_node(int index) {
        auto &node = tree_[index];
        if (tree_.size() >= tree_node_limit_) {
            if (!node.nodes_needed)
                node.nodes_needed = 1;
            return;
        }
        std::vector<Frame> children;
        visit_successors(node.state, [&](const Frame &child) { children.push_back(child); });
        if (children.empty()) {
            solve_node(index);
            return;
        }
        node.nodes_needed = children.size();
        if (tree_.size() + node.nodes_needed > tree_node_limit_)
            return;
        std::stable_sort(children.begin(), children.end(), [](const Frame &a, const Frame &b) {
            return a.time < b.time;
        });
        node.expansion = Expansion::expanded;
        const Plan inherited = node.best;
        const int first_child = int(tree_.size());
        for (const auto &child : children) {
            const int child_index = int(tree_.size());
            tree_[index].children.push_back(child_index);
            tree_.push_back({child, index});
            if (starts_with(inherited.end, child, child.depth))
                tree_.back().best = inherited;
            refresh_selection(child_index);
            index_tree_node(child_index);
        }
        // All siblings must exist before suppression can close their parent.
        for (int child = first_child; child < int(tree_.size()); ++child)
            check_created_dominance(child);
        refresh_selection_path(index);
        ++expanded_nodes_;
        if (tree_[index].expansion == Expansion::expanded &&
            std::all_of(tree_[index].children.begin(), tree_[index].children.end(),
                        [&](int child) { return inactive(tree_[child]); })) solve_node(index);
    }

    bool set_tree_options(int expansion_batches, double visit_bonus, int node_limit) {
        if (expansion_batches < 1 || node_limit < 1 || !std::isfinite(visit_bonus) || visit_bonus < 0.)
            return false;
        tree_expansion_batches_ = static_cast<uint32_t>(expansion_batches);
        tree_visit_bonus_ = visit_bonus;
        tree_node_limit_ = static_cast<size_t>(node_limit);
        return true;
    }

    double exploration_for(const TreeNode &parent) const {
        // Uniform purchase prior of one. Rescale both terms only for coefficients above one.
        return std::min(1., tree_visit_bonus_) * std::sqrt(double(parent.visits));
    }

    double selection_quality(double finish) const {
        // Missing completions stay competitive without inventing a valid plan.
        const double ranked_finish = std::isfinite(finish) ? finish : 144. * 3600.;
        const double remaining = event_limit - start_.time;
        return remaining / (remaining + std::max(0., ranked_finish - start_.time));
    }

    double child_score(const TreeNode &child, double exploration) const {
        if (inactive(child)) return 0.;
        const double weight = 1. / std::max(1., tree_visit_bonus_);
        if (mean_reward_ || momentum_weight_ > 0) {
            const double quality = mean_reward_ ? child.reward_sum / std::max(1u, child.visits) :
                selection_quality(child.selection_finish);
            const double recent = child.momentum * std::exp2(-double(batches_ - child.momentum_batch) / 128.);
            return weight * (quality + momentum_weight_ * recent) + exploration / (child.visits + 1.);
        }
        return weight * selection_quality(child.selection_finish) +
               exploration / (child.visits + 1.);
    }

    int preferred_child(const TreeNode &node) const {
        if (pending_expansion_ >= 0 && !inactive(tree_[pending_expansion_])) {
            for (int child : tree_[pending_expansion_].children) {
                if (inactive(tree_[child]) || tree_[child].visits) continue;
                for (int path = child; tree_[path].parent >= 0; path = tree_[path].parent)
                    if (&tree_[tree_[path].parent] == &node) return path;
                break;
            }
        }
        int best = -1;
        const double exploration = exploration_for(node);
        for (int child : node.children) {
            if (inactive(tree_[child])) continue;
            if (!tree_[child].visits) return child;
            if (best < 0 || child_score(tree_[child], exploration) > child_score(tree_[best], exploration))
                best = child;
        }
        return best;
    }

    int pending_expansion_child() {
        if (pending_expansion_ < 0) return -1;
        if (!inactive(tree_[pending_expansion_])) {
            for (int child : tree_[pending_expansion_].children) {
                check_terminal(child);
                if (!inactive(tree_[child]) && !tree_[child].visits) return child;
            }
        }
        pending_expansion_ = -1;
        return -1;
    }

    int choose_tree_node() {
        // Complete sibling coverage before scores can divert work to another branch.
        const int pending = pending_expansion_child();
        if (pending >= 0) return pending;
        int index = 0;
        while (!inactive(tree_[0])) {
            check_terminal(index);
            if (inactive(tree_[index])) {
                index = 0;
                continue;
            }
            if (tree_[index].expansion == Expansion::leaf) {
                if (tree_[index].batches < tree_expansion_batches_)
                    return index;
                if (tree_.size() + tree_[index].nodes_needed <= tree_node_limit_) {
                    expand_node(index);
                    pending_expansion_ = index;
                    const int child = pending_expansion_child();
                    if (child >= 0) return child;
                }
            }
            if (inactive(tree_[index])) { index = 0; continue; }
            const auto &node = tree_[index];
            if (node.children.empty())
                return index;
            index = preferred_child(node);
            if (index < 0) throw std::runtime_error("Unsolved node has no selectable child");
        }
        return -1;
    }

    void record_tree(int index, const Plan &plan) {
        ++tree_[index].batches;
        for (int current = index; current >= 0; current = tree_[current].parent) {
            if (mean_reward_ || momentum_weight_ > 0) {
                auto &node = tree_[current];
                const auto quality = [&](double finish) {
                    return selection_quality(finish);
                };
                const double sample = quality(plan.finish);
                node.reward_sum += sample;
                node.momentum = node.momentum * std::exp2(-double(batches_ - node.momentum_batch) / 128.) +
                                std::max(0., sample - quality(node.best.finish));
                node.momentum_batch = batches_;
            }
            ++tree_[current].visits;
        }
        if (graft_mode_ < 2) {
            score_tree_plan(index, plan);
            return;
        }
        std::vector<GraftSource> sources;
        score_tree_plan(index, plan, false, &sources);
        broadcast_grafts(sources);
    }

    void score_tree_plan(int index, const Plan &plan, bool graft = false,
                         std::vector<GraftSource> *sources = nullptr) {
        const auto &leaf = tree_[index];
        if (!std::isfinite(plan.finish) || !model_.valid(plan.end) ||
            !starts_with(plan.end, leaf.state, leaf.state.depth))
            return;
        if (plan.finish >= leaf.best.finish - 1e-7 && archive_.size() == archive_limit &&
            plan.finish >= archive_.back().finish - 1e-7 && !improves_tree_path(plan))
            return;

        Plan overall{{}, INF};
        overall.finish = replay_order(plan.end.moves, plan.end.depth, overall.end);
        if (!std::isfinite(overall.finish))
            return;
        credit_tree_plan(overall, true, sources);
        if (!starts_with(overall.end, leaf.state, leaf.state.depth)) {
            // Global replay can choose to finish before the last locked purchase.
            const int locked = leaf.state.depth;
            Plan conditional = plan;
            if (!graft)
                conditional.finish = model_.replay(leaf.state, plan.end.moves + locked,
                                                   plan.end.depth - locked, nullptr, goal_, conditional.end);
            if (std::isfinite(conditional.finish))
                credit_tree_plan(conditional, false, sources);
        }
        record(overall.finish, overall.end);
    }

    int matching_child(const TreeNode &node, const Plan &plan) const {
        const int depth = node.state.depth;
        if (depth >= plan.end.depth)
            return -1;
        const auto child = std::find_if(node.children.begin(), node.children.end(), [&](int id) {
            return tree_[id].state.moves[depth] == plan.end.moves[depth];
        });
        return child == node.children.end() ? -1 : *child;
    }

    bool improves_tree_path(const Plan &plan) const {
        for (int index = 0; index >= 0; index = matching_child(tree_[index], plan))
            if (plan.finish < tree_[index].best.finish - 1e-7)
                return true;
        return false;
    }

    void credit_tree_plan(const Plan &plan, bool include_root = true,
                          std::vector<GraftSource> *sources = nullptr, bool polish = false) {
        // A verified completion scores every prefix it follows. Only the actual batch counts as a visit.
        int last = 0;
        for (int index = 0; index >= 0; index = matching_child(tree_[index], plan)) {
            last = index;
            auto &node = tree_[index];
            if ((index != 0 || include_root) && plan.finish < node.best.finish - 1e-7) {
                node.best = plan;
                if (polish) ++node.polish_updates;
                update_donor(index);
                if (sources && node.grafts->nodes.size() > 1 && node.state.depth < plan.end.depth)
                    sources->push_back({index, plan});

            }
        }
        refresh_selection_path(last);
    }

    void index_tree_node(int index) {
        graft_received_.push_back(0);
        if (!graft_mode_ && !dominance_pruning_)
            return;
        auto &node = tree_[index];
        std::array<uint8_t, MAX_SLOTS> levels{};
        std::copy_n(node.state.levels, levels.size(), levels.begin());
        node.grafts = &graft_groups_[levels];
        if (graft_mode_ >= 2 || dominance_pruning_)
            node.grafts->nodes.push_back(index);
        if (fingerprint_grafts_)
            graft_history_.push_back({});
        update_donor(index);
    }

    void update_donor(int index) {
        const auto &node = tree_[index];
        auto *group = node.grafts;
        if (group && std::isfinite(node.best.finish) &&
            (group->best < 0 || node.best.finish < tree_[group->best].best.finish))
            group->best = index;
    }

    void try_graft(int index, const Plan &donor) {
        const auto &recipient = tree_[index];
        const int depth = recipient.state.depth;
        if (donor.end.depth <= depth)
            return;
        ++graft_attempts_;
        ++graft_received_[index];
        Plan candidate{{}, INF};
        candidate.finish = model_.replay(recipient.state, donor.end.moves + depth,
                                         donor.end.depth - depth, nullptr, goal_, candidate.end);
        if (candidate.finish < recipient.best.finish - 1e-7) {
            const double previous = recipient.best.finish;
            score_tree_plan(index, candidate, true);
            if (recipient.best.finish < previous - 1e-7)
                ++graft_improvements_;
        }
    }

    uint64_t suffix_fingerprint(const GraftSource &source) const {
        uint64_t hash = 14695981039346656037ull;
        for (int i = tree_[source.node].state.depth; i < source.witness.end.depth; ++i) {
            hash ^= source.witness.end.moves[i];
            hash *= 1099511628211ull;
        }
        return hash ? hash : 1; // Reserve zero for empty history slots.
    }

    void broadcast_grafts(const std::vector<GraftSource> &sources) {
        struct Offer {
            const GraftSource *source;
            int target;
            uint64_t fingerprint;
            size_t order;
        };
        const uint64_t before = graft_attempts_;
        const size_t limit = graft_mode_ == 2 ? 10 : std::numeric_limits<size_t>::max();
        const auto send = [&](const Offer &offer) {
            const auto previous = graft_attempts_;
            try_graft(offer.target, offer.source->witness);
            if (graft_attempts_ == previous)
                return;
            if (fingerprint_grafts_) {
                auto &history = graft_history_[offer.target];
                std::move_backward(history.begin(), history.end() - 1, history.end());
                history.front() = offer.fingerprint;
            }
        };
        std::vector<Offer> offers;
        // Original improvements are captured before any graft replay can change them.
        for (auto source = sources.rbegin(); source != sources.rend(); ++source) {
            const auto fingerprint = fingerprint_grafts_ ? suffix_fingerprint(*source) : 0;
            for (int target : tree_[source->node].grafts->nodes) {
                if (target == source->node)
                    continue;
                if (fingerprint_grafts_) {
                    const auto &history = graft_history_[target];
                    if (std::find(history.begin(), history.end(), fingerprint) != history.end()) {
                        ++graft_repeat_skips_;
                        continue;
                    }
                }
                const Offer offer{&*source, target, fingerprint, offers.size()};
                if (order_grafts_by_count_)
                    offers.push_back(offer);
                else
                    send(offer);
                if (graft_attempts_ - before == limit)
                    break;
            }
            if (graft_attempts_ - before == limit)
                break;
        }
        if (!offers.empty()) {
            send_least_received(offers,graft_received_,limit,[&](const Offer &offer) {
                bool repeat = false;
                if (fingerprint_grafts_) {
                    const auto &history = graft_history_[offer.target];
                    repeat = std::find(history.begin(),history.end(),offer.fingerprint) != history.end();
                }
                if (repeat) { ++graft_repeat_skips_; return false; }
                const auto previous = graft_attempts_;
                send(offer);
                return graft_attempts_ != previous;
            });
        }
        const auto fanout = graft_attempts_ - before;
        broadcast_attempts_ += fanout;
        max_broadcast_fanout_ = std::max(max_broadcast_fanout_, fanout);
    }

    bool polish_tree() {
        const int index = choose_tree_node();
        if (index < 0) return false;
        const auto &node = tree_[index];
        if (graft_mode_ && !node.batches && node.grafts && node.grafts->best >= 0 && node.grafts->best != index)
            try_graft(index, tree_[node.grafts->best].best);
        improve(node.state, node.best, index);
        return true;
    }

    void record_rollout(double finish) {
        ++rollout_stats_[2];
        if (!std::isfinite(finish)) return;
        const double previous_mean = rollout_stats_[1] ? rollout_stats_[0] / rollout_stats_[1] : finish;
        rollout_stats_[0] += finish;
        ++rollout_stats_[1];
        rollout_stats_[3] += (finish - previous_mean) * (finish - rollout_stats_[0] / rollout_stats_[1]);
    }

    void improve(const Frame &prefix, const Plan &plan, int tree_index) {
        // Every cycle restarts from this node's best completion, never a cached walk.
        const auto starting_plan = std::isfinite(plan.finish) ? plan : construct_plan(prefix);
        Order order;
        if (std::isfinite(starting_plan.finish))
            order.assign(starting_plan.end.moves + prefix.depth, starting_plan.end.moves + starting_plan.end.depth);
        // Rebuild the tail in token order; neutral tail moves do not persist between batches.
        for (uint8_t id : tokens_) {
            if (model_.action_level(id) >= prefix.levels[model_.action_slot(id)] &&
                std::find(order.begin(), order.end(), id) == order.end())
                order.push_back(id);
        }
        if (order.empty()) {
            Frame witness{};
            const double finish = model_.replay(prefix, nullptr, 0, nullptr, goal_, witness);
            record_rollout(finish);
            record_tree(tree_index, {witness, finish});
            return;
        }
        Frame result{};
        int64_t counts[14]{};
        const int seed = static_cast<int>(rng_() & 0x7fffffffu);
        const double finish = model_.improve(&prefix, order.data(), int(order.size()), goal_, seed,
                                             batch_evaluations_, INF, options_, &result, counts);
        evaluations_ += counts[0];
        for (int i = 0; i < 14; ++i)
            diagnostics_[i] += counts[i];
        record_rollout(finish);
        record_tree(tree_index, {result, finish});
    }

    Model model_;
    Frame start_;
    double goal_;
    std::mt19937 rng_;
    int batch_evaluations_;
    SearchOptions options_;
    Order tokens_;
    std::vector<Profile> profiles_;
    std::vector<Plan> archive_;
    std::vector<TreeNode> tree_;
    std::map<std::array<uint8_t, MAX_SLOTS>, GraftGroup> graft_groups_;
    std::vector<std::array<uint64_t, 4>> graft_history_;
    std::vector<uint64_t> graft_received_;
    int graft_mode_ = 0;
    bool fingerprint_grafts_ = false, order_grafts_by_count_ = false;
    uint64_t graft_attempts_ = 0, graft_improvements_ = 0;
    uint64_t broadcast_attempts_ = 0, max_broadcast_fanout_ = 0;
    uint64_t graft_repeat_skips_ = 0;
    int pending_expansion_ = -1;
    uint32_t tree_expansion_batches_ = 0;
    int expanded_nodes_ = 0;
    double tree_visit_bonus_ = 0.;
    bool mean_reward_ = false;
    bool dominance_pruning_ = false;
    HybridDominanceScratch dominance_scratch_;
    uint64_t dominance_checks_ = 0, dominance_comparisons_ = 0, dominated_nodes_ = 0;
    double momentum_weight_ = 0.;
    size_t tree_node_limit_ = 0;
    uint64_t batches_ = 0, evaluations_ = 0, initializations_ = 0;
    std::array<int64_t, 14> diagnostics_{};
    // Unsaved display telemetry; draining it cannot change search/checkpoint state.
    std::array<double, 4> rollout_stats_{};
    bool complete_on_start_ = false;
    ProofStatus proof_status_ = ProofStatus::idle;
    std::vector<ProofNode> proof_stack_;
    uint64_t proof_nodes_ = 0, proof_limit_ = 0;
    int proof_bound_mode_ = 0;
    std::optional<idle_events::ProofBounds> proof_bounds_;
};
} // namespace

API const char *ie_session_error() {
    return session_error.c_str();
}

API int ie_session_experimental_policy(Session *session, int mean_reward, double momentum_weight) {
    return session && session->experimental_policy(mean_reward, momentum_weight);
}

API int ie_session_dominance_policy(Session *session, int enabled) {
    return session && session->dominance_policy(enabled);
}

API void ie_session_dominance_statistics(const Session *session, int64_t *out) {
    if (session && out) session->dominance_statistics(out);
}

API int ie_session_dominator(const Session *session, int index) {
    return session ? session->dominator(index) : -1;
}

API int ie_session_reward_statistics(const Session *session, int id, double *out) {
    return session && session->reward_statistics(id, out);
}

API Session *ie_session_create(const Model *model, const WireFrame *start, double goal, uint32_t seed,
                               const double *profiles, int profile_count,
                               double restart_probability, int prefix_every, int batch_evaluations,
                               const SearchOptions *options, const int *caps, int champions,
                               int resources) {
    if (!model || !start || start->depth || !profiles || !options || !caps) {
        session_error = "Missing input to search session";
        return nullptr;
    }
    try {
        return new Session(*model, Frame(*start), goal, seed, profiles, profile_count, restart_probability,
                           prefix_every, batch_evaluations, *options, caps, champions, resources);
    } catch (const std::exception &error) {
        session_error = error.what();
        return nullptr;
    }
}

API Session *ie_session_create_locked(const Model *model, const WireFrame *start, double goal,
                                      uint32_t seed, const double *profiles, int profile_count,
                                      double restart_probability, int prefix_every, int batch_evaluations,
                                      const SearchOptions *options, const int *caps, int champions,
                                      int resources, const uint8_t *prefix, int length) {
    if (!model || !model->has_toggles() || !start || start->depth || !profiles || !options ||
        !caps || !prefix || length < 1 || length > order_limit)
        return nullptr;
    try {
        Frame root(*start);
        if (!model->valid(root))
            throw std::invalid_argument("Invalid search start");
        for (int i = 0; i < length; ++i) {
            Frame next;
            double rates[5];
            model->rates(root, rates);
            if (!model->legal(root, prefix[i]) ||
                !model->buy(root, prefix[i], rates, event_limit, next))
                throw std::invalid_argument("The locked purchase prefix could not be replayed");
            root = std::move(next);
        }
        return new Session(*model, root, goal, seed, profiles, profile_count, restart_probability,
                           prefix_every, batch_evaluations, *options, caps, champions, resources);
    } catch (const std::exception &error) {
        session_error = error.what();
        return nullptr;
    }
}

API void ie_session_delete(Session *session) {
    delete session;
}

API int ie_session_step(Session *session, int batches) {
    if (!session)
        return 0;
    try {
        return session->step(batches);
    } catch (const std::exception &error) {
        session_error = error.what();
        return -1;
    }
}

API double ie_session_batches(const Session *session) {
    return session ? session->batches() : 0.;
}

API double ie_session_evaluations(const Session *session) {
    return session ? session->evaluations() : 0.;
}

API void ie_session_take_rollout_stats(Session *session, double *out) {
    if (session && out) session->take_rollout_stats(out);
}

API int ie_session_expanded_nodes(const Session *session) {
    return session ? session->expanded_nodes() : 0;
}

API int ie_session_candidate_count(const Session *session) {
    return session ? session->count() : 0;
}

API double ie_session_candidate(const Session *session, int index, WireFrame *out) {
    if (!session || !out)
        return INF;
    Frame result;
    const double finish = session->candidate(index, result);
    *out = result;
    return finish;
}

API double ie_session_best(const Session *session, WireFrame *out) {
    return ie_session_candidate(session, 0, out);
}

API int ie_session_seed_plan(Session *session, const uint8_t *moves, int length) {
    try {
        return session && session->seed_plan(moves, length);
    } catch (const std::exception &error) {
        session_error = error.what();
        return 0;
    }
}

API int ie_session_polish_plan(Session *session, const uint8_t *moves, int length) {
    try {
        return session && session->seed_plan(moves, length, true);
    } catch (const std::exception &error) {
        session_error = error.what();
        return 0;
    }
}

API double ie_session_node_polish_updates(const Session *session, int index) {
    return session ? session->node_polish_updates(index) : 0.;
}

API int ie_session_enable_tree(Session *session, int expansion_batches, double visit_bonus, int node_limit,
                               int graft_mode, int fingerprint_grafts, int order_grafts_by_count) {
    try {
        return session && session->enable_tree(expansion_batches, visit_bonus, node_limit, graft_mode,
                                               fingerprint_grafts != 0, order_grafts_by_count != 0);
    } catch (const std::exception &error) {
        session_error = error.what();
        return 0;
    }
}

API double ie_session_graft_attempts(const Session *session) {
    return session ? session->graft_attempts() : 0.;
}

API double ie_session_node_grafts_received(const Session *session, int index) {
    return session ? session->node_grafts_received(index) : 0.;
}

API double ie_session_graft_improvements(const Session *session) {
    return session ? session->graft_improvements() : 0.;
}

API double ie_session_broadcast_attempts(const Session *session) {
    return session ? session->broadcast_attempts() : 0.;
}

API double ie_session_max_broadcast_fanout(const Session *session) {
    return session ? session->max_broadcast_fanout() : 0.;
}

API double ie_session_graft_repeat_skips(const Session *session) {
    return session ? session->graft_repeat_skips() : 0.;
}

API double ie_session_tree_node(const Session *session, int id, uint32_t *info,
                                WireFrame *prefix, WireFrame *witness) {
    if (!session || !info || !prefix || !witness)
        return INF;
    Frame state, plan;
    const double finish = session->tree_node(id, info, state, plan);
    *prefix = state;
    *witness = plan;
    return finish;
}

API double ie_session_tree_score(const Session *session, int id) {
    return session ? session->tree_score(id) : INF;
}

API int ie_session_update_tree_options(Session *session, int expansion_batches, double visit_bonus, int node_limit) {
    return session && session->update_tree_options(expansion_batches, visit_bonus, node_limit);
}

API int ie_session_remaining_actions(const Session *session) {
    return session ? session->remaining_actions() : 0;
}

API int ie_session_proof_start(Session *session, double node_limit) {
    try {
        if (!session)
            return 0;
        session->start_proof(node_limit);
        return 1;
    } catch (const std::exception &error) {
        session_error = error.what();
        return 0;
    }
}

API int ie_session_proof_step(Session *session, int max_nodes) {
    try {
        return session ? session->proof_step(max_nodes) : 0;
    } catch (const std::exception &error) {
        session_error = error.what();
        return -1;
    }
}

API int ie_session_proof_status(const Session *session) {
    return session ? session->proof_status() : 0;
}

API double ie_session_proof_nodes(const Session *session) {
    return session ? session->proof_nodes() : 0.;
}

API int ie_session_proof_bound_mode(Session *session, int mode) {
    return session && session->set_proof_bound_mode(mode);
}

API double ie_session_initializations(const Session *session) {
    return session ? session->initializations() : 0.;
}
API void ie_session_diagnostics(const Session *session, int64_t *out) {
    if (session && out) session->diagnostics(out);
}

thread_local std::string checkpoint_bytes;
API const char *ie_session_save(const Session *session) {
    try {
        if (!session) return nullptr;
        checkpoint_bytes = session->save_checkpoint();
        return checkpoint_bytes.data();
    } catch (const std::exception &error) {
        session_error = error.what();
        checkpoint_bytes.clear();
        return nullptr;
    }
}
API int ie_session_save_size() { return static_cast<int>(checkpoint_bytes.size()); }
API int ie_session_load(Session *session, const char *data, int length) {
    try {
        if (!session) return 0;
        session->load_checkpoint(data, length);
        return 1;
    } catch (const std::exception &error) {
        session_error = error.what();
        return 0;
    }
}

API int ie_session_node_count(const Session *session) {
    return session ? session->node_count() : 0;
}
API int ie_session_node_size() { return static_cast<int>(sizeof(TreeNode)); }
