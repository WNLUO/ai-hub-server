// 2026-12-25：常驻薄壳——只管窗口与核心进程生命周期；核心按数据目录指针启动，
// 换代后子进程自动重拉起并刷新窗口，外壳自身永不更新、不重启。
// 2026-12-18：打包版优先用随包的 Node、core 和插件；开发期没有 resources 时回退到系统 node。
// 2026-12-16：退出先给核心发 SIGTERM 等它收尾，超时才强杀，避免留下孤儿进程。
// 2026-12-12：核心服务按相对路径启动，工作目录必须是 dsh-desktop 而不是 src-tauri；
// dev 与安装位置不同时可用 DSH_DESKTOP_CORE_CWD 显式指定。
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::{Manager, State};

const CORE_PORT: u16 = 37811;
const CORE_URL: &str = "http://127.0.0.1:37811/";

/// 核心服务的子进程句柄与退出标志；换代重拉起和窗口退出共用同一份状态。
struct CoreProcess {
    child: Arc<Mutex<Option<Child>>>,
    shutting_down: Arc<AtomicBool>,
}

impl Drop for CoreProcess {
    fn drop(&mut self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.child.lock() {
            if let Some(child) = guard.as_mut() {
                stop_core(child);
            }
        }
    }
}

/// 先让核心自己收尾（断连接、关 Codex 服务），等不到再强杀。
fn stop_core(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("/bin/kill").args(["-TERM", pid.as_str()]).status();
        for _ in 0..30 {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                Err(_) => break,
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[tauri::command]
fn core_running(core: State<'_, CoreProcess>) -> bool {
    core.child.lock().map(|g| g.is_some()).unwrap_or(false)
}

fn data_home() -> PathBuf {
    if let Ok(home) = std::env::var("DSH_DESKTOP_HOME") {
        return PathBuf::from(home);
    }
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    PathBuf::from(base).join(".dsh-desktop")
}

/// 随包 Node 的文件名按平台不同：Windows 是可执行文件 node.exe，其它平台是 node。
#[cfg(windows)]
const NODE_BIN: &str = "node.exe";
#[cfg(not(windows))]
const NODE_BIN: &str = "node";

/// 指针指向当前生效的完整核心资源目录（node + core + dist + plugin）。
fn pointer_resources() -> Option<PathBuf> {
    let raw = std::fs::read_to_string(data_home().join("current-resources.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let dir = PathBuf::from(value.get("dir")?.as_str()?);
    if dir.join(NODE_BIN).exists() && dir.join("core").join("src").join("server.js").exists() {
        Some(dir)
    } else {
        None
    }
}

/// Windows 上 GUI 进程直接拉起控制台程序会弹一个黑色日志窗；隐藏它，日志落到数据目录。
#[cfg(windows)]
fn quiet_core_command(command: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    command.creation_flags(CREATE_NO_WINDOW);
    let dir = data_home();
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(out) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("core.log"))
    {
        if let Ok(err) = out.try_clone() {
            command.stdout(std::process::Stdio::from(out));
            command.stderr(std::process::Stdio::from(err));
        }
    }
}

fn spawn_from_dir(resources: &Path, pid: u32) -> Result<Child, String> {
    let node = resources.join(NODE_BIN);
    let script = resources.join("core").join("src").join("server.js");
    let mut command = Command::new(&node);
    command.arg(&script).current_dir(resources.join("core"));
    command.env("DSH_DESKTOP_PLUGIN_HOST", "1");
    // 外壳被系统或进程管理器强杀时 Drop 不一定跑得到，核心自己盯着父进程退出。
    command.env("DSH_DESKTOP_PARENT_PID", pid.to_string());
    command.env("DSH_DESKTOP_RESOURCES", resources);
    let plugin = resources.join("plugin").join("node_modules").join("dsh-mobile-plugin");
    if plugin.exists() {
        command.env("DSH_DESKTOP_PACKAGE", &plugin);
    }
    #[cfg(windows)]
    quiet_core_command(&mut command);
    command
        .spawn()
        .map_err(|error| format!("启动内置核心失败: {error}"))
}

/// 开发期的仓库根：target/debug/<exe> 往上三级。
fn dev_root() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|exe| {
        let mut dir = exe.parent()?.to_path_buf();
        for _ in 0..3 {
            dir = dir.parent()?.to_path_buf();
        }
        Some(dir)
    })
}

/// 起核心服务：指针目录优先，其次是随包 resources，最后是开发期的系统 node。
fn spawn_core(app: &tauri::App, pid: u32) -> Result<(Child, bool), String> {
    if let Ok(command) = std::env::var("DSH_DESKTOP_CORE_CMD") {
        let mut parts = command.split_whitespace();
        let program = parts.next().ok_or_else(|| "DSH_DESKTOP_CORE_CMD 为空".to_string())?;
        let child = Command::new(program)
            .args(parts)
            .spawn()
            .map_err(|error| format!("启动核心服务失败: {error}"))?;
        return Ok((child, false));
    }

    let bundled = app.path().resource_dir().ok().map(|dir| dir.join("resources"));
    if let Some(dir) = pointer_resources().or_else(|| bundled.clone().filter(|p| p.join(NODE_BIN).exists())) {
        return spawn_from_dir(&dir, pid).map(|child| (child, true));
    }

    let root = std::env::var("DSH_DESKTOP_CORE_CWD")
        .map(PathBuf::from)
        .ok()
        .or_else(dev_root)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
    let mut command = Command::new("node");
    command.args(["core/src/server.js"]).current_dir(&root);
    command.env("DSH_DESKTOP_PLUGIN_HOST", "1");
    command.env("DSH_DESKTOP_PARENT_PID", pid.to_string());
    if let Some(bundled) = bundled {
        command.env("DSH_DESKTOP_RESOURCES", &bundled);
    }
    #[cfg(windows)]
    quiet_core_command(&mut command);
    let plugin = root.join("node_modules").join("dsh-mobile-plugin");
    if plugin.exists() {
        command.env("DSH_DESKTOP_PACKAGE", &plugin);
    }
    command
        .spawn()
        .map(|child| (child, false))
        .map_err(|error| format!("启动开发期核心失败: {error}"))
}

fn core_ready() -> bool {
    let addr = ("127.0.0.1", CORE_PORT);
    addr.to_socket_addrs()
        .ok()
        .and_then(|mut iter| iter.next())
        .and_then(|socket| TcpStream::connect_timeout(&socket, Duration::from_millis(300)).ok())
        .is_some()
}

/// 核心换代重启后，等本机端口重新就绪再刷新窗口，让界面跟着换到新版。
fn wait_and_reload(handle: &tauri::AppHandle, packed: bool) {
    if !packed {
        return;
    }
    for _ in 0..100 {
        if core_ready() {
            if let Some(window) = handle.get_webview_window("main") {
                if let Ok(url) = CORE_URL.parse::<tauri::Url>() {
                    let _ = window.navigate(url);
                }
            }
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .manage(CoreProcess {
            child: Arc::new(Mutex::new(None)),
            shutting_down: Arc::new(AtomicBool::new(false)),
        })
        .invoke_handler(tauri::generate_handler![core_running])
        .setup(|app| {
            let pid = std::process::id();
            let state = app.state::<CoreProcess>();
            match spawn_core(app, pid) {
                Ok((child, packed)) => {
                    if let Ok(mut guard) = state.child.lock() {
                        *guard = Some(child);
                    }
                    let handle = app.handle().clone();
                    let children = state.child.clone();
                    let shutting_down = state.shutting_down.clone();
                    std::thread::spawn(move || {
                        wait_and_reload(&handle, packed);
                        loop {
                            if shutting_down.load(Ordering::SeqCst) {
                                return;
                            }
                            let exited = children.lock().map(|mut guard| {
                                if let Some(child) = guard.as_mut() {
                                    matches!(child.try_wait(), Ok(Some(_)) | Err(_))
                                } else {
                                    true
                                }
                            }).unwrap_or(false);
                            if exited && !shutting_down.load(Ordering::SeqCst) {
                                std::thread::sleep(Duration::from_millis(400));
                                if let Some(dir) = pointer_resources()
                                    .or_else(|| app_resources(&handle))
                                {
                                    if let Ok(child) = spawn_from_dir(&dir, pid) {
                                        if let Ok(mut guard) = children.lock() {
                                            *guard = Some(child);
                                        }
                                        wait_and_reload(&handle, true);
                                        continue;
                                    }
                                }
                                std::thread::sleep(Duration::from_secs(2));
                            } else {
                                std::thread::sleep(Duration::from_millis(300));
                            }
                        }
                    });
                }
                Err(error) => eprintln!("{error}"),
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("启动 AI-HUB Server 失败");
    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }) {
            let control = app_handle.state::<CoreProcess>();
            control.shutting_down.store(true, Ordering::SeqCst);
            let taken = control.child.lock().ok().and_then(|mut guard| guard.take());
            if let Some(mut child) = taken {
                stop_core(&mut child);
            }
        }
    });
}

fn app_resources(handle: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = handle.path().resource_dir().ok()?.join("resources");
    if dir.join(NODE_BIN).exists() {
        Some(dir)
    } else {
        None
    }
}
