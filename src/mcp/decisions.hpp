#pragma once

#include <functional>
#include <optional>
#include <string>

#include "core/json.hpp"

namespace hyperagent::mcp::decisions {

using Value = core::json::Value;

using Elicitor = std::function<std::optional<Value>(const Value& params)>;
void set_elicitor(Elicitor elicitor);

std::string ask_owner(const Value& args);

}
