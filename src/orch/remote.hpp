#pragma once

#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "core/json.hpp"

namespace hyperagent::orch::remote {

using Value = core::json::Value;

struct Endpoint {
    std::string host;
    std::string port;
};

bool valid_invite(std::string_view text);
std::filesystem::path registry_file();
std::filesystem::path script_file();
std::vector<std::string> names();
bool is_remote(const std::string& name);
std::string harness_of(const std::string& name);
std::filesystem::path stand_in(const std::string& name);
Endpoint endpoint(const std::string& name);
Value session_of(const std::string& name);
Value add(const std::string& name, const std::string& invite, const std::string& harness);
Value remove(const std::string& name);
Value list();
void stop_tunnel(const std::string& name);
void stop_tunnels();
void ensure_dependencies();
std::string node_binary();

}
