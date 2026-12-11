#pragma once

// Versioned same-source checkpoints. Frames include toggle-production history.
class Checkpoint {
  public:
    std::string &bytes;
    bool reading;
    size_t offset = 0;
    Checkpoint(std::string &data, bool restore) : bytes(data), reading(restore) {}

    template <typename T> void value(T &item) {
        static_assert(std::is_arithmetic_v<T> || std::is_enum_v<T>);
        if (reading) {
            if (offset + sizeof(T) > bytes.size())
                throw std::runtime_error("Truncated MCTS checkpoint");
            std::memcpy(&item, bytes.data() + offset, sizeof(T));
            offset += sizeof(T);
        } else bytes.append(reinterpret_cast<const char *>(&item), sizeof(T));
    }
    template <typename T, size_t N> void value(std::array<T, N> &items) {
        for (auto &item : items) value(item);
    }
    template <typename T> void value(std::vector<T> &items) {
        uint32_t size = static_cast<uint32_t>(items.size());
        value(size);
        if (size > 1000000 || (reading && size > bytes.size() - offset))
            throw std::runtime_error("Invalid MCTS checkpoint collection");
        if (reading) items.resize(size);
        for (auto &item : items) value(item);
    }
    void value(std::string &text) {
        std::vector<uint8_t> chars(text.begin(), text.end());
        value(chars);
        if (reading) text.assign(chars.begin(), chars.end());
    }
    void value(Frame &frame) {
        value(frame.time);
        for (auto &x : frame.stock) value(x);
        for (auto &x : frame.levels) value(x);
        for (auto &x : frame.moves) value(x);
        value(frame.depth);
        if (frame.depth < 0 || frame.depth > order_limit)
            throw std::runtime_error("Invalid checkpoint purchase count");
        std::vector<idle_events::HybridLot> lots;
        if (!reading && frame.flex) lots = *frame.flex;
        value(lots);
        if (reading) frame.flex = lots.empty() ? nullptr :
            std::make_shared<const std::vector<idle_events::HybridLot>>(std::move(lots));
    }
    void value(idle_events::HybridLot &lot) {
        value(lot.seconds); value(lot.regular_rate); value(lot.alternate_rate);
        value(lot.regular); value(lot.alternate); value(lot.champion); value(lot.phase);
    }
    void value(Plan &plan) { value(plan.end); value(plan.finish); }
    void value(TreeNode &node) {
        value(node.state); value(node.parent); value(node.children); value(node.best);
        value(node.visits); value(node.batches); value(node.expansion);
        value(node.polish_updates);
        uint32_t needed = static_cast<uint32_t>(node.nodes_needed);
        value(needed);
        if (reading) node.nodes_needed = needed;
    }
};
