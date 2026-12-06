#include "cli/open.hpp"

#include <cstdlib>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

#include "core/install.hpp"
#include "core/paths.hpp"
#include "core/platform.hpp"
#include "orch/config.hpp"

namespace hyperagent::cli::open {

namespace {

void set_default_environment(const char* name, const char* value)
{
    core::platform::set_default_environment(name, value);
}

[[noreturn]] void exec_claude(const std::vector<std::string>& args)
{
    std::vector<std::string> argv{"claude"};
    argv.insert(argv.end(), args.begin(), args.end());
    core::platform::exec_program(argv);
}

std::filesystem::path working_root(const std::optional<core::install::Manifest>& manifest)
{
    std::error_code ignored;
    if (core::paths::is_shipped() && manifest
        && std::filesystem::is_directory(manifest->parent, ignored)) {
        return manifest->parent;
    }
    return core::paths::repo_root();
}

}

void add_command(CLI::App& app)
{
    auto* command = app.add_subcommand("open", "set the MCP timeouts and launch claude in the projects folder");
    command->allow_extras();
    command->callback([command]() {
        const auto manifest = core::install::read();
        if (manifest) {
            for (const auto& [name, value] : core::install::environment(*manifest)) {
                set_default_environment(name.c_str(), value.c_str());
            }
        }
        set_default_environment("MCP_TIMEOUT", orch::config::startup_timeout().c_str());
        set_default_environment("MCP_TOOL_TIMEOUT", orch::config::tool_timeout().c_str());
        std::filesystem::current_path(working_root(manifest));
        exec_claude(command->remaining());
    });
}

}
