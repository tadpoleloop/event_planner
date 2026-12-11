#pragma once

#include <cstddef>
#include <cstdint>
#include <map>
#include <queue>
#include <utility>
#include <vector>

// Only the selected recipient changes count, so other heap priorities stay valid.
template<class Offer, class Send>
void send_least_received(const std::vector<Offer> &offers,
        const std::vector<uint64_t> &received, size_t limit, Send send) {
    std::map<int,std::vector<const Offer *>> recipients;
    for (const auto &offer : offers) recipients[offer.target].push_back(&offer);
    struct Cursor { int target; size_t next; };
    const auto later = [&](const Cursor &a, const Cursor &b) {
        return std::pair(received[a.target],recipients.at(a.target)[a.next]->order) >
               std::pair(received[b.target],recipients.at(b.target)[b.next]->order);
    };
    std::priority_queue<Cursor,std::vector<Cursor>,decltype(later)> pending(later);
    for (const auto &[target,items] : recipients) pending.push({target,0});
    size_t sent = 0;
    while (!pending.empty() && sent < limit) {
        auto cursor = pending.top(); pending.pop();
        if (send(*recipients.at(cursor.target)[cursor.next])) ++sent;
        if (++cursor.next < recipients.at(cursor.target).size()) pending.push(cursor);
    }
}
