#include "idle_events/interval_lp.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <limits>
#include <vector>

namespace idle_events {
int minimum_intervals(const double* rows, const double* bounds, int count,
                      int columns, int intervals, double milliseconds,
                      double* values, double* fallback) {
    using Clock = std::chrono::steady_clock;
    const auto started = Clock::now();
    if (!rows || !bounds || !values || !fallback || count <= 0 || columns <= 0 ||
        intervals <= 0 || intervals > columns || std::isnan(milliseconds) || milliseconds <= 0)
        return 0;
    // Bound allocation arithmetic before adding tableau bookkeeping rows/columns.
    if (count > 100000 || columns > 100000 ||
        static_cast<size_t>(count + 3) * (columns + 2) > 16000000) return 0;
    const int objective = count, auxiliary = count + 1, earlier = count + 2;
    const int artificial = columns, rhs = columns + 1, stride = columns + 2;
    constexpr double epsilon = 1e-10;
    std::vector<double> storage(static_cast<size_t>(count + 3) * stride, 0);
    auto row = [&](int i) { return storage.data() + static_cast<size_t>(i) * stride; };
    std::vector<int> basis(count), outside(columns + 1);
    for (int i = 0; i < count; ++i) {
        if (!std::isfinite(bounds[i])) return 0;
        for (int j = 0; j < columns; ++j) {
            const double value = rows[static_cast<size_t>(i) * columns + j];
            if (!std::isfinite(value)) return 0;
            row(i)[j] = value;
        }
        row(i)[artificial] = -1;
        row(i)[rhs] = bounds[i];
        basis[i] = columns + i;
    }
    for (int j = 0; j <= columns; ++j) outside[j] = j == artificial ? -1 : j;
    std::fill(row(objective), row(objective) + intervals, 1);
    for (int j = 0; j < intervals - 1; ++j) row(earlier)[j] = intervals - 1 - j;
    row(auxiliary)[artificial] = 1;
    auto pivot = [&](int r, int column) {
        double* source = row(r);
        const double inverse = 1 / source[column];
        for (int i = 0; i < count + 3; ++i) {
            if (i == r) continue;
            double* target = row(i);
            const double factor = target[column] * inverse;
            if (factor) for (int j = 0; j <= rhs; ++j)
                if (j != column) target[j] -= source[j] * factor;
            target[column] = -factor;
        }
        for (int j = 0; j <= rhs; ++j) if (j != column) source[j] *= inverse;
        source[column] = inverse;
        std::swap(basis[r], outside[column]);
    };
    int pivots = 0;
    auto optimize = [&](int target) {
        const double* coefficients = row(target);
        while (pivots < 4000 &&
               std::chrono::duration<double, std::milli>(Clock::now() - started).count() <
                   milliseconds - (target == earlier ? 10 : 0)) {
            int enter = -1;
            for (int j = 0; j <= artificial; ++j) {
                if (target != auxiliary && outside[j] == -1) continue;
                // Secondary optimization stays on the primary optimum's face.
                if (target == earlier && std::abs(row(objective)[j]) > epsilon) continue;
                if (coefficients[j] >= -epsilon) continue;
                if (enter < 0 || coefficients[j] < coefficients[enter] - epsilon ||
                    (std::abs(coefficients[j] - coefficients[enter]) <= epsilon && outside[j] < outside[enter]))
                    enter = j;
            }
            if (enter < 0) return true;
            int exit = -1;
            double ratio = std::numeric_limits<double>::infinity();
            for (int i = 0; i < count; ++i) {
                const double* current = row(i);
                if (current[enter] <= epsilon) continue;
                const double candidate = current[rhs] / current[enter];
                if (candidate < ratio - epsilon ||
                    (std::abs(candidate - ratio) <= epsilon && (exit < 0 || basis[i] < basis[exit]))) {
                    exit = i;
                    ratio = candidate;
                }
            }
            if (exit < 0) return false;
            pivot(exit, enter);
            ++pivots;
        }
        return false;
    };
    int least = 0;
    for (int i = 1; i < count; ++i) if (row(i)[rhs] < row(least)[rhs]) least = i;
    if (row(least)[rhs] < -epsilon) {
        pivot(least, artificial);
        if (!optimize(auxiliary) || std::abs(row(auxiliary)[rhs]) > epsilon) return 0;
        const auto remaining = std::find(basis.begin(), basis.end(), -1);
        if (remaining != basis.end()) {
            const int r = static_cast<int>(remaining - basis.begin());
            int largest = 0;
            for (int j = 1; j <= artificial; ++j)
                if (std::abs(row(r)[j]) > std::abs(row(r)[largest])) largest = j;
            if (std::abs(row(r)[largest]) > epsilon) pivot(r, largest);
        }
    }
    if (!optimize(objective)) return 0;
    auto point = [&](double* output) {
        std::fill(output, output + columns, 0);
        for (int i = 0; i < count; ++i)
            if (basis[i] >= 0 && basis[i] < columns) output[basis[i]] = row(i)[rhs];
    };
    auto valid = [&](const double* output) {
        for (int j = 0; j < columns; ++j)
            if (!std::isfinite(output[j]) || output[j] < -epsilon) return false;
        return true;
    };
    point(values);
    if (!valid(values)) return 0;
    if (!optimize(earlier)) return 1;
    std::copy(values, values + columns, fallback);
    point(values);
    auto total = [&](const double* output, bool purchases) {
        double result = 0;
        const int end = purchases ? intervals - 1 : intervals;
        for (int j = 0; j < end; ++j)
            result += purchases ? (intervals - 1 - j) * output[j] : std::max(0.0, output[j]);
        return result;
    };
    bool refined = valid(values) && total(values, false) <= total(fallback, false) + 1e-9 &&
                   total(values, true) <= total(fallback, true) + 1e-9;
    for (int i = 0; refined && i < count; ++i) {
        double sum = 0;
        for (int j = 0; j < columns; ++j) sum += rows[static_cast<size_t>(i) * columns + j] * values[j];
        if (sum > bounds[i] + 1e-8) refined = false;
    }
    if (refined) return 2;
    std::copy(fallback, fallback + columns, values);
    return 1;
}
}
