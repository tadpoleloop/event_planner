#include "idle_events/model.hpp"
#include "idle_events/interval_lp.hpp"
#include <algorithm>
#include <cmath>
#include <exception>
#include <string>

#if defined(__EMSCRIPTEN__)
#include <emscripten/emscripten.h>
#define API extern "C" EMSCRIPTEN_KEEPALIVE
#elif defined(_WIN32)
#define API extern "C" __declspec(dllexport)
#else
#define API extern "C" __attribute__((visibility("default")))
#endif

#ifndef IDLE_EVENTS_SOURCE_SHA
#define IDLE_EVENTS_SOURCE_SHA "untracked"
#endif

using idle_events::Frame;
using idle_events::WireFrame;
using idle_events::MAX_ACTIONS;
using idle_events::Model;
using idle_events::SearchOptions;
static thread_local std::string last_error;

API int ie_minimum_intervals(const double* rows, const double* bounds, int count,
                            int columns, int intervals, double milliseconds,
                            double* values, double* fallback) {
    try {
        return idle_events::minimum_intervals(rows, bounds, count, columns, intervals,
                                             milliseconds, values, fallback);
    } catch (const std::exception& error) {
        last_error = error.what();
        return 0;
    }
}

API const char *ie_source_hash() {
    return IDLE_EVENTS_SOURCE_SHA;
}
API const char *ie_last_error() {
    return last_error.c_str();
}
API int ie_frame_size() {
    return sizeof(WireFrame);
}
API int ie_options_size() {
    return sizeof(SearchOptions);
}
API void *ie_model_create_boosted(const int *caps, const double *prices, const double *revenue,
                                  const double *duration, int champions, int resources, int ads,
                                  int gems) {
    if (!caps || !prices || !revenue || !duration) {
        last_error = "Null event data";
        return nullptr;
    }
    try {
        if (ads != 0 && ads != 1) {
            last_error = "Ad boost must be on or off";
            return nullptr;
        }
        return new Model(caps, prices, revenue, duration, champions, resources, ads == 1, gems);
    } catch (const std::exception &error) {
        last_error = error.what();
        return nullptr;
    }
}
API void *ie_model_create(const int *caps, const double *prices, const double *revenue,
                          const double *duration, int champions, int resources) {
    return ie_model_create_boosted(caps, prices, revenue, duration, champions, resources, 1, 0);
}
API void *ie_model_create_toggle(const int *caps, const double *prices, const double *revenue,
                                 const double *duration, int champions, int resources, int ads,
                                 int gems, const double *alternate, const int *flags) {
    if (!caps || !prices || !revenue || !duration || !alternate || !flags || (ads != 0 && ads != 1))
        return nullptr;
    try {
        return new Model(caps, prices, revenue, duration, champions, resources, ads == 1, gems,
                         alternate, flags);
    } catch (const std::exception &error) {
        last_error = error.what();
        return nullptr;
    }
}

API double ie_toggle_trace(const Model *model, const WireFrame *start, const uint8_t *order,
                           int length, double goal, WireFrame *frames, double *alternate) {
    if (!model || !start || !frames || !alternate || (length && !order) ||
        !model->has_toggles() || start->depth || length < 0 || length > MAX_ACTIONS ||
        !(goal > 0) || !model->valid(Frame(*start)))
        return idle_events::INF;
    return model->toggle_trace(Frame(*start), order, length, goal, frames, alternate);
}

API int ie_toggle_phases(const Model *model, const WireFrame *start, const uint8_t *order,
                         int length, idle_events::TogglePhase *phases) {
    static_assert(sizeof(idle_events::TogglePhase) == 5 * (1 + 2 * idle_events::MAX_CHAMPIONS) * sizeof(double));
    if (!model || !start || !phases || (length && !order) || length < 0 || length > MAX_ACTIONS ||
        !model->has_toggles() || !model->valid(Frame(*start)))
        return 0;
    return model->toggle_phases(Frame(*start), order, length, phases);
}

API void ie_model_delete(void *model) {
    delete static_cast<Model *>(model);
}
API void ie_rates(const Model *model, const WireFrame *state, double *output) {
    if (model->valid(Frame(*state)))
        model->rates(Frame(*state), output);
    else
        std::fill(output, output + 5, std::numeric_limits<double>::quiet_NaN());
}
API int ie_buy(const Model *model, const WireFrame *state, int id, double not_before, WireFrame *output) {
    if (!model->valid(Frame(*state)) || !std::isfinite(not_before))
        return 0;
    double flow[5];
    model->rates(Frame(*state), flow);
    Frame before(*state), next;
    if (!model->legal(before, id) ||
        !model->buy_at(before, id, flow, idle_events::INF, not_before, next))
        return 0;
    *output = next;
    return 1;
}
API double ie_replay(const Model *model, const WireFrame *start, const uint8_t *order, int length,
                     const double *not_before, double goal, WireFrame *output) {
    if (!model->valid(Frame(*start)) || length < 0 || length > MAX_ACTIONS || !std::isfinite(goal) || goal <= 0)
        return idle_events::INF;
    if (not_before)
        for (int i = 0; i < length; ++i)
            if (!std::isfinite(not_before[i]) || not_before[i] < 0)
                return idle_events::INF;
    Frame result;
    const double finish = model->replay(Frame(*start), order, length, not_before, goal, result);
    *output = result;
    return finish;
}
#if !defined(__EMSCRIPTEN__)
API int ie_replay_steps(const Model *model, const WireFrame *start, const uint8_t *order, int length,
                        WireFrame *output) {
    if (!model->valid(Frame(*start)) || length < 0 || length > MAX_ACTIONS)
        return 0;
    Frame state(*start);
    for (int i = 0; i < length; ++i) {
        double flow[5];
        model->rates(state, flow);
        Frame next;
        if (!model->legal(state, order[i]) ||
            !model->buy(state, order[i], flow, idle_events::INF, next))
            return 0;
        state = next;
    }
    *output = state;
    return 1;
}
API double ie_stochastic(const Model *model, const WireFrame *start, const uint8_t *order, int length,
                         double goal, double horizon, double temperature, double guide_bias,
                         int has_guide, const double *draws, WireFrame *output, int64_t *counts) {
    if (!model->valid(Frame(*start)) || length < 0 || length > MAX_ACTIONS || goal <= 0 || !std::isfinite(goal))
        return idle_events::INF;
    Frame before(*start), result;
    const double finish = model->stochastic(&before, order, length, goal, horizon, temperature,
                                            guide_bias, has_guide, draws, &result, counts);
    *output = result;
    return finish;
}
API double ie_construct(const Model *model, const WireFrame *start, double goal, const double *weights,
                        const double *bias, const double *draws, WireFrame *output, int64_t *counts) {
    if (!model->valid(Frame(*start)) || goal <= 0 || !std::isfinite(goal))
        return idle_events::INF;
    Frame before(*start), result;
    const double finish = model->construct(&before, goal, weights, bias, draws, &result, counts);
    *output = result;
    return finish;
}
API double ie_improve(const Model *model, const WireFrame *start, uint8_t *order, int length,
                      double goal, int seed, int evaluations, double seconds,
                      const SearchOptions *options, WireFrame *output, int64_t *counts) {
    if (!model->valid(Frame(*start)) || length < 0 || length > MAX_ACTIONS || evaluations < 1 || goal <= 0 ||
        !std::isfinite(goal) || options->acceptance < 0 || options->acceptance > 1 ||
        options->mutation < 0 || options->mutation > 2 || options->cold <= 0 ||
        options->hot < options->cold || !std::isfinite(options->hot) ||
        !std::isfinite(options->cold))
        return idle_events::INF;
    Frame before(*start), result;
    const double finish = model->improve(&before, order, length, goal, seed, evaluations, seconds,
                                         *options, &result, counts);
    *output = result;
    return finish;
}
#endif
