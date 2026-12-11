#pragma once

#include <string>

#include "core/json.hpp"

namespace hyperagent::mcp::prompts {

using Value = core::json::Value;

inline constexpr char orchestrate_name[] = "orchestrate";

Value list();
bool known(const std::string& name);
Value get(const std::string& name);

}
