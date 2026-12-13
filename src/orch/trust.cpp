#include "orch/trust.hpp"

#include <cstdlib>
#include <set>
#include <system_error>

#include "core/files.hpp"
#include "core/json.hpp"
#include "core/paths.hpp"
#include "orch/harness.hpp"

namespace hyperagent::orch::trust {

namespace {

namespace fs = std::filesystem;
using Value = core::json::Value;

constexpr std::string_view trust_flag = "hasTrustDialogAccepted";

std::set<std::string> folder_spellings(const std::string& cwd)
{
    const std::string absolute = core::paths::absolute_path(cwd);
    return {absolute, core::paths::resolve(absolute).string()};
}

}

fs::path claude_config_file()
{
    const char* config_dir = std::getenv("CLAUDE_CONFIG_DIR");
    const fs::path base = config_dir != nullptr && *config_dir != '\0' ? fs::path(config_dir)
                                                                        : core::paths::expand_user("~");
    return base / ".claude.json";
}

bool accept_folder(const std::string& harness, const std::string& cwd)
{
    if (cwd.empty() || !harness::is_claude_family(harness)) {
        return false;
    }
    const fs::path file = core::paths::resolve(claude_config_file());
    const auto bytes = core::files::read_bytes(file);
    auto config = bytes ? core::json::parse(*bytes) : std::optional<Value>(Value::object());
    if (!config || !config->is_object()) {
        return false;
    }
    Value& projects = (*config)["projects"];
    if (!projects.is_object()) {
        projects = Value::object();
    }
    bool changed = false;
    for (const auto& folder : folder_spellings(cwd)) {
        Value& entry = projects[folder];
        if (!entry.is_object()) {
            entry = Value::object();
        }
        if (!core::json::truthy(core::json::member(&entry, std::string(trust_flag)))) {
            entry[std::string(trust_flag)] = true;
            changed = true;
        }
    }
    if (!changed) {
        return false;
    }
    std::error_code ignored;
    fs::create_directories(file.parent_path(), ignored);
    const fs::path staged = file.string() + ".orch-trust";
    core::files::write_bytes(staged, config->dump(2, ' ', false, Value::error_handler_t::replace));
    fs::permissions(staged, fs::perms::owner_read | fs::perms::owner_write, ignored);
    fs::rename(staged, file, ignored);
    return !ignored;
}

}
