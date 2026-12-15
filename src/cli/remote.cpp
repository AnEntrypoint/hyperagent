#include "cli/remote.hpp"

#include <cstdlib>
#include <exception>
#include <iostream>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "core/json.hpp"
#include "core/paths.hpp"
#include "core/platform.hpp"
#include "core/text.hpp"
#include "orch/config.hpp"
#include "orch/orch.hpp"
#include "orch/remote.hpp"
#include "orch/trust.hpp"

namespace hyperagent::cli::remote {

namespace {

using Value = core::json::Value;

struct HostOptions {
    std::string project;
    std::string name;
    std::string harness = std::string(orch::config::default_harness);
    std::string cwd;
    bool new_invite = false;
    bool trust_only = false;
};

struct AddOptions {
    std::string name;
    std::string invite;
    std::string harness = std::string(orch::config::default_harness);
    bool no_check = false;
};

[[noreturn]] void leave(int code)
{
    std::cout.flush();
    std::cerr.flush();
    std::exit(code);
}

template <typename Action>
void guarded(Action action)
{
    try {
        action();
    } catch (const std::exception& failure) {
        std::cerr << "hyperagent: " << failure.what() << "\n";
        leave(1);
    }
    leave(0);
}

void print(const Value& value)
{
    std::cout << core::json::dumps(value, core::json::spaced) << "\n";
}

void host_peer(const HostOptions& options)
{
    orch::ProjectSelector selector;
    selector.project = options.project;
    if (!options.cwd.empty()) {
        selector.cwd = options.cwd;
    }
    selector.harness = options.harness;
    const Value target = orch::project_target(selector);
    const std::string cwd = core::json::str_or_empty(core::json::member(&target, "cwd"));
    const std::string name = orch::config::check_name(options.name.empty() ? options.project : options.name);
    if (options.trust_only) {
        orch::trust::accept_folder(options.harness, cwd);
        return;
    }
    orch::remote::ensure_dependencies();
    orch::ensure_server();
    orch::trust::accept_folder(options.harness, cwd);
    std::vector<std::string> argv{orch::remote::node_binary(),
                                  orch::remote::script_file().string(),
                                  "host",
                                  orch::config::orch_dir().string(),
                                  options.project,
                                  name,
                                  options.harness,
                                  cwd,
                                  orch::config::port(),
                                  core::paths::executable_path().string()};
    if (options.new_invite) {
        argv.emplace_back("--new-invite");
    }
    std::cout.flush();
    core::platform::exec_program(argv);
}

std::string invite_text(const std::string& given)
{
    if (given != "-") {
        return given;
    }
    std::string line;
    std::getline(std::cin, line);
    return std::string(core::text::strip(line));
}

void add_remote(const AddOptions& options)
{
    Value out = orch::remote::add(options.name, invite_text(options.invite), options.harness);
    if (!options.no_check) {
        try {
            const Value session = orch::remote::session_of(options.name);
            out["reachable"] = true;
            out["hub"] = session.is_object() && core::json::truthy(core::json::member(&session, "alive"));
        } catch (const std::exception& failure) {
            out["reachable"] = false;
            out["error"] = failure.what();
        }
    }
    print(out);
}

}

void add_command(CLI::App& app)
{
    {
        auto options = std::make_shared<HostOptions>();
        auto* command = app.add_subcommand(
            "host-peer", "host a project's peer for a remote controller and print its input invite");
        command->add_option("project", options->project, "project folder name beside this one")->required();
        command->add_option("--name", options->name, "peer name the controller uses (default: the project)");
        command->add_option("--harness", options->harness, "claude, codex or freebuff");
        command->add_option("--cwd", options->cwd, "project directory, when it is not beside this one");
        command->add_flag("--new-invite", options->new_invite, "revoke the saved invite and print a new one");
        command->add_flag("--trust-only", options->trust_only, "accept folder trust for the project and exit");
        command->callback([options]() { guarded([options]() { host_peer(*options); }); });
    }
    {
        auto* group = app.add_subcommand("remote", "register and manage remote peers hosted with host-peer");
        group->require_subcommand(1);
        {
            auto options = std::make_shared<AddOptions>();
            auto* command = group->add_subcommand("add", "register a remote peer by its input invite");
            command->add_option("name", options->name, "peer name used by instruct and resume_project")->required();
            command->add_option("invite", options->invite, "the invite host-peer printed, or - to read it from stdin")
                ->required();
            command->add_option("--harness", options->harness, "harness the host runs");
            command->add_flag("--no-check", options->no_check, "do not connect to the host now");
            command->callback([options]() { guarded([options]() { add_remote(*options); }); });
        }
        {
            auto name = std::make_shared<std::string>();
            auto* command = group->add_subcommand("remove", "forget a remote peer and stop its tunnel");
            command->add_option("name", *name)->required();
            command->callback([name]() { guarded([name]() { print(orch::remote::remove(*name)); }); });
        }
        {
            auto* command = group->add_subcommand("list", "list remote peers (invites are not shown)");
            command->callback([]() { guarded([]() { print(orch::remote::list()); }); });
        }
    }
}

}
