#pragma once

#include <filesystem>
#include <functional>
#include <optional>
#include <string>
#include <vector>

#include "core/json.hpp"
#include "mcp/outputs.hpp"

namespace hyperagent::mcp::workspace {

using Value = core::json::Value;

inline constexpr char cycle_uri[] = "hyperagent://cycle";
inline constexpr char decisions_uri[] = "hyperagent://decisions";
inline constexpr char gate_uri[] = "hyperagent://gate";
inline constexpr char queue_prefix[] = "hyperagent://queue/";
inline constexpr char spec_prefix[] = "hyperagent://spec/";
inline constexpr char queue_template[] = "hyperagent://queue/{peer}";
inline constexpr char spec_template[] = "hyperagent://spec/{name}";

std::filesystem::path specs_dir();
std::filesystem::path queue_dir();
std::vector<std::string> spec_names();
std::vector<std::string> queue_names();
std::vector<std::string> peer_names();
std::vector<std::string> saved_session_ids(const std::optional<std::string>& peer);

Value resource_list();
Value resource_templates();
bool owns_uri(const std::string& uri);
resources::Content read(const std::string& uri);

using ChangeHandler = std::function<void(const std::vector<std::string>& uris)>;
[[noreturn]] void watch_changes(const ChangeHandler& on_change);

}
