#pragma once

#include <functional>
#include <string>

#include "core/json.hpp"
#include "orch/orch.hpp"

namespace hyperagent::mcp {

using Value = core::json::Value;

class TurnBook {
public:
    std::string start(const Value& job, const orch::TurnOptions& options);
    Value collect(const std::string& turn_id, double wait_seconds);
};

TurnBook& turn_book();

using CompletionHook = std::function<void(const Value& summary)>;
void set_completion_hook(CompletionHook hook);

}
