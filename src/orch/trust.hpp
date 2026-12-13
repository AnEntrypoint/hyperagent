#pragma once

#include <filesystem>
#include <string>

namespace hyperagent::orch::trust {

std::filesystem::path claude_config_file();
bool accept_folder(const std::string& harness, const std::string& cwd);

}
