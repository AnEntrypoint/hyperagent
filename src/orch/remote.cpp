#include "orch/remote.hpp"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <regex>
#include <string>
#include <system_error>
#include <thread>
#include <vector>

#if !defined(_WIN32)
#include <fcntl.h>
#include <signal.h>
#include <sys/types.h>
#include <unistd.h>
#endif

#include <boost/asio/connect.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/ip/tcp.hpp>

#include "core/files.hpp"
#include "core/http.hpp"
#include "core/platform.hpp"
#include "core/process.hpp"
#include "core/text.hpp"
#include "orch/config.hpp"
#include "orch/orch.hpp"

#if defined(_WIN32)
#include <stdlib.h>
#endif

namespace hyperagent::orch::remote {

namespace {

namespace fs = std::filesystem;

constexpr auto tunnel_start_limit = std::chrono::seconds(20);
constexpr auto remote_request_limit = std::chrono::seconds(20);

fs::path tunnel_dir()
{
    return config::orch_dir() / "remote";
}

fs::path port_file(const std::string& name)
{
    return tunnel_dir() / (name + ".port");
}

fs::path pid_file(const std::string& name)
{
    return tunnel_dir() / (name + ".pid");
}

fs::path log_file(const std::string& name)
{
    return tunnel_dir() / (name + ".log");
}

void keep_private(const fs::path& path)
{
    std::error_code ignored;
    fs::permissions(path, fs::perms::owner_read | fs::perms::owner_write, fs::perm_options::replace, ignored);
}

Value read_registry()
{
    const auto parsed = core::json::read_file(registry_file());
    if (parsed && parsed->is_object()) {
        return *parsed;
    }
    return Value::object();
}

void write_registry(const Value& registry)
{
    const auto file = registry_file();
    core::files::ensure_parent_directory(file);
    const auto staged = file.string() + ".tmp";
    core::files::write_bytes(staged, "");
    keep_private(staged);
    core::files::write_bytes(staged, core::json::dumps(registry, core::json::spaced) + "\n");
    std::error_code ignored;
    fs::remove(file, ignored);
    fs::rename(staged, file);
    keep_private(file);
}

std::optional<std::string> recorded_port(const std::string& name)
{
    const auto text = core::files::read_bytes(port_file(name));
    if (!text) {
        return std::nullopt;
    }
    const std::string port(core::text::strip(*text));
    if (port.empty() || port.size() > 5 || port.find_first_not_of("0123456789") != std::string::npos) {
        return std::nullopt;
    }
    return port;
}

bool port_answers(const std::string& port)
{
    try {
        boost::asio::io_context io;
        boost::asio::ip::tcp::resolver resolver(io);
        boost::asio::ip::tcp::socket socket(io);
        boost::system::error_code error;
        boost::asio::connect(socket, resolver.resolve("127.0.0.1", port), error);
        return !error;
    } catch (const std::exception&) {
        return false;
    }
}

std::optional<fs::path> on_path(const std::string& program)
{
    const char* path = std::getenv("PATH");
    if (path == nullptr) {
        return std::nullopt;
    }
    const std::string listed(path);
    std::size_t start = 0;
    while (start <= listed.size()) {
        const std::size_t stop = std::min(listed.find(core::platform::path_separator, start), listed.size());
        const std::string folder = listed.substr(start, stop - start);
        start = stop + 1;
        if (folder.empty()) {
            continue;
        }
        const fs::path candidate = fs::path(folder) / (program + core::platform::executable_suffix);
        if (core::platform::is_executable(candidate)) {
            return candidate;
        }
    }
    return std::nullopt;
}

core::platform::ProcessId spawn_tunnel(const std::string& name)
{
    const std::vector<std::string> argv{node_binary(), script_file().string(), "connect",
                                        config::orch_dir().string(), name};
    const fs::path log = log_file(name);
#if defined(_WIN32)
    std::vector<std::string> environment;
    for (char** entry = _environ; entry != nullptr && *entry != nullptr; ++entry) {
        environment.emplace_back(*entry);
    }
    return core::platform::spawn_detached(argv, environment, config::root_dir(), log);
#else
    const int output = ::open(log.c_str(), O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    if (output < 0) {
        throw Error("cannot open " + log.string());
    }
    std::vector<std::string> owned = argv;
    std::vector<char*> args;
    for (auto& argument : owned) {
        args.push_back(argument.data());
    }
    args.push_back(nullptr);
    const std::string root = config::root_dir().string();
    const pid_t child = ::fork();
    if (child < 0) {
        ::close(output);
        throw Error("fork failed");
    }
    if (child == 0) {
        ::setsid();
        if (::chdir(root.c_str()) != 0) {
            ::_exit(127);
        }
        const int input = ::open("/dev/null", O_RDONLY);
        if (input >= 0) {
            ::dup2(input, STDIN_FILENO);
        }
        ::dup2(output, STDOUT_FILENO);
        ::dup2(output, STDERR_FILENO);
        ::execvp(args.front(), args.data());
        ::_exit(127);
    }
    ::close(output);
    return child;
#endif
}

class TunnelLock {
public:
    explicit TunnelLock(const std::string& name)
    {
        const auto path = tunnel_dir() / (name + ".lock");
        fs::create_directories(path.parent_path());
        handle_ = core::platform::lock_open(path);
        if (handle_ == core::platform::no_lock || !core::platform::lock_wait(handle_)) {
            throw Error("cannot lock " + path.string());
        }
    }
    ~TunnelLock()
    {
        core::platform::lock_release(handle_);
    }
    TunnelLock(const TunnelLock&) = delete;
    TunnelLock& operator=(const TunnelLock&) = delete;

private:
    core::platform::LockHandle handle_ = core::platform::no_lock;
};

std::optional<std::string> live_port(const std::string& name)
{
    const auto port = recorded_port(name);
    if (port && port_answers(*port)) {
        return port;
    }
    return std::nullopt;
}

}

bool valid_invite(std::string_view text)
{
    static const std::regex shape("^[0-9a-f]{64}\\.[0-9a-f]{64}$");
    return std::regex_match(text.begin(), text.end(), shape);
}

fs::path registry_file()
{
    return config::orch_dir() / "remotes.json";
}

fs::path script_file()
{
    return config::root_dir() / "scripts" / "remote" / "remote-peer.mjs";
}

std::string node_binary()
{
    if (const char* chosen = std::getenv("HYPERAGENT_NODE"); chosen != nullptr && *chosen != '\0') {
        return chosen;
    }
    if (const auto found = on_path("node")) {
        return found->string();
    }
    throw Error("remote peers need Node.js on PATH (or HYPERAGENT_NODE)");
}

void ensure_dependencies()
{
    const fs::path folder = script_file().parent_path();
    if (core::files::is_directory(folder / "node_modules" / "sharesies")) {
        return;
    }
    const auto npm = on_path("npm");
    if (!npm) {
        throw Error("remote peers need npm to install " + folder.string() + " once (npm install --prefix " +
                    folder.string() + ")");
    }
    const auto result = core::process::run_capture(
        {npm->string(), "install", "--prefix", folder.string(), "--no-audit", "--no-fund"});
    if (result.exit_code != 0 || !core::files::is_directory(folder / "node_modules" / "sharesies")) {
        throw Error("npm install --prefix " + folder.string() + " failed:\n" + result.standard_error);
    }
}

std::vector<std::string> names()
{
    std::vector<std::string> found;
    const Value registry = read_registry();
    for (const auto& [name, entry] : registry.items()) {
        if (config::valid_name(name) && entry.is_object()) {
            found.push_back(name);
        }
    }
    return found;
}

bool is_remote(const std::string& name)
{
    const Value registry = read_registry();
    return config::valid_name(name) && registry.contains(name) && registry[name].is_object();
}

std::string harness_of(const std::string& name)
{
    const Value registry = read_registry();
    const Value* entry = core::json::member(&registry, name);
    const std::string harness = core::json::str_or_empty(core::json::member(entry, "harness"));
    return harness.empty() ? std::string(config::default_harness) : harness;
}

fs::path stand_in(const std::string& name)
{
    return tunnel_dir() / "peers" / name;
}

Endpoint endpoint(const std::string& name)
{
    if (!is_remote(name)) {
        return {config::host(), config::port()};
    }
    if (const auto port = live_port(name)) {
        return {"127.0.0.1", *port};
    }
    ensure_dependencies();
    const TunnelLock one(name);
    if (const auto port = live_port(name)) {
        return {"127.0.0.1", *port};
    }
    std::error_code ignored;
    fs::remove(port_file(name), ignored);
    const auto child = spawn_tunnel(name);
    const auto deadline = std::chrono::steady_clock::now() + tunnel_start_limit;
    while (std::chrono::steady_clock::now() < deadline) {
        if (const auto port = live_port(name)) {
            return {"127.0.0.1", *port};
        }
        if (core::platform::child_exited(child)) {
            break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
    const auto log = core::files::read_tail_bytes(log_file(name), 2000).value_or("");
    throw Error("the tunnel to remote peer " + name + " did not start\n" + log);
}

Value session_of(const std::string& name)
{
    const Endpoint target = endpoint(name);
    const auto response =
        core::http::get(target.host, target.port, "/sessions?as=" + name, remote_request_limit);
    if (response.status != 200 || core::http::header(response, "server") != "ccbridge") {
        throw Error("remote peer " + name + " answered " + std::to_string(response.status) + ": " +
                    std::string(core::text::strip(response.body)));
    }
    const auto parsed = core::json::parse(response.body);
    if (!parsed || !parsed->is_object()) {
        throw Error("remote peer " + name + " returned invalid JSON");
    }
    const Value* entry = core::json::member(&*parsed, name);
    if (entry == nullptr || !entry->is_object()) {
        return Value(nullptr);
    }
    Value shown = *entry;
    shown["cwd"] = stand_in(name).string();
    shown["remote"] = true;
    return shown;
}

Value add(const std::string& name, const std::string& invite, const std::string& harness)
{
    config::check_name(name);
    const std::string trimmed(core::text::strip(invite));
    if (!valid_invite(trimmed)) {
        throw Error("not an invite: expected <seed>.<host key> as printed by hyperagent host-peer");
    }
    Value registry = read_registry();
    const bool replaced = registry.contains(name);
    Value entry = Value::object();
    entry["invite"] = trimmed;
    entry["harness"] = harness.empty() ? std::string(config::default_harness) : harness;
    registry[name] = entry;
    if (replaced) {
        stop_tunnel(name);
    }
    write_registry(registry);
    fs::create_directories(stand_in(name));
    Value out = Value::object();
    out["name"] = name;
    out["state"] = replaced ? "replaced" : "added";
    out["harness"] = entry["harness"];
    out["cwd"] = stand_in(name).string();
    return out;
}

Value remove(const std::string& name)
{
    config::check_name(name);
    Value registry = read_registry();
    Value out = Value::object();
    out["name"] = name;
    if (!registry.contains(name)) {
        out["state"] = "unknown";
        return out;
    }
    stop_tunnel(name);
    registry.erase(name);
    write_registry(registry);
    out["state"] = "removed";
    return out;
}

Value list()
{
    Value out = Value::array();
    for (const auto& name : names()) {
        Value row = Value::object();
        row["name"] = name;
        row["harness"] = harness_of(name);
        const auto port = live_port(name);
        row["tunnel"] = port ? Value("127.0.0.1:" + *port) : Value(nullptr);
        out.push_back(row);
    }
    return out;
}

void stop_tunnel(const std::string& name)
{
    const auto text = core::files::read_bytes(pid_file(name));
    if (text) {
        const std::string pid(core::text::strip(*text));
        if (!pid.empty() && pid.find_first_not_of("0123456789") == std::string::npos) {
            core::platform::terminate_process(std::stoll(pid));
        }
    }
    std::error_code ignored;
    fs::remove(pid_file(name), ignored);
    fs::remove(port_file(name), ignored);
}

void stop_tunnels()
{
    for (const auto& name : names()) {
        stop_tunnel(name);
    }
}

}
