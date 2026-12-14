#pragma once

namespace idle_events {
// Row-major Ax <= b, x >= 0. Status: 0 unavailable, 1 primary, 2 refined.
// Outputs each have columns elements; fallback is populated for status 2.
int minimum_intervals(const double* rows, const double* bounds, int count,
                      int columns, int intervals, double milliseconds,
                      double* values, double* fallback);
}
