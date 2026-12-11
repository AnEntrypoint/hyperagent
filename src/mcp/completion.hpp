#pragma once

#include "core/json.hpp"

namespace hyperagent::mcp::completion {

using Value = core::json::Value;

Value complete(const Value& params);

}
