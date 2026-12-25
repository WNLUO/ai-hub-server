// 2026-12-18：打包版优先用随包的 Node、core 和插件；开发期没有 resources 时回退到系统 node。
// 2026-12-16：退出先给核心发 SIGTERM 等它收尾，超时才强杀，避免留下孤儿进程。
// 2026-12-12：核心服务按相对路径启动，工作目录必须是 dsh-desktop 而不是 src-tauri；
// dev 与安装位置不同时可用 DSH_DESKTOP_CORE_CWD 显式指定。
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::{Manager, State};

/// 核心服务的子进程句柄；应用退出时一并收掉，避免留孤儿进程占着端口。
struct CoreProcess(Mutex<Option<Child>>);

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

impl Drop for CoreProcess {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(child) = guard.as_mut() {
                stop_core(child);
            }
        }
    }
}

#[tauri::command]
fn core_running(core: State<'_, CoreProcess>) -> bool {
    core.0.lock().map(|g| g.is_some()).unwrap_or(false)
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

/// 随包 Node 的文件名按平台不同：Windows 是可执行文件 node.exe，其它平台是 node。
#[cfg(windows)]
const NODE_BIN: &str = "node.exe";
#[cfg(not(windows))]
const NODE_BIN: &str = "node";

/// Windows 上 GUI 进程直接拉起控制台程序会弹一个黑色日志窗；隐藏它，日志落到数据目录。
#[cfg(windows)]
fn quiet_core_command(command: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    command.creation_flags(CREATE_NO_WINDOW);
    let dir = std::env::var("DSH_DESKTOP_HOME")
        .ok()
        .or_else(|| std::env::var("USERPROFILE").ok().map(|home| format!("{home}\\.dsh-desktop")));
    if let Some(dir) = dir {
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(out) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(format!("{dir}\\core.log"))
        {
            if let Ok(err) = out.try_clone() {
                command.stdout(std::process::Stdio::from(out));
                command.stderr(std::process::Stdio::from(err));
            }
        }
    }
}

/// 起核心服务：随包资源优先，其次是 DSH_DESKTOP_CORE_CMD，最后是开发期的仓库路径。
fn spawn_core(app: &tauri::App) -> Result<Child, String> {
    if let Ok(command) = std::env::var("DSH_DESKTOP_CORE_CMD") {
        let mut parts = command.split_whitespace();
        let program = parts.next().ok_or_else(|| "DSH_DESKTOP_CORE_CMD 为空".to_string())?;
        return Command::new(program)
            .args(parts)
            .spawn()
            .map_err(|error| format!("启动核心服务失败: {error}"));
    }

    if let Ok(resource_dir) = app.path().resource_dir() {
        let resources = resource_dir.join("resources");
        let node = resources.join(NODE_BIN);
        let script = resources.join("core").join("src").join("server.js");
        if node.exists() && script.exists() {
            let plugin = resources.join("plugin").join("node_modules").join("dsh-mobile-plugin");
            let mut command = Command::new(&node);
            command.arg(&script).current_dir(resources.join("core"));
            command.env("DSH_DESKTOP_PLUGIN_HOST", "1");
            // 外壳被系统或进程管理器强杀时 Drop 不一定跑得到，核心自己盯着父进程退出。
            command.env("DSH_DESKTOP_PARENT_PID", std::process::id().to_string());
            if plugin.exists() {
                command.env("DSH_DESKTOP_PACKAGE", &plugin);
            }
            #[cfg(windows)]
            quiet_core_command(&mut command);
            return command
                .spawn()
                .map_err(|error| format!("启动内置核心失败: {error}"));
        }
    }

    let root = std::env::var("DSH_DESKTOP_CORE_CWD")
        .map(PathBuf::from)
        .ok()
        .or_else(dev_root)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
    let mut command = Command::new("node");
    command.args(["core/src/server.js"]).current_dir(&root);
    command.env("DSH_DESKTOP_PLUGIN_HOST", "1");
    command.env("DSH_DESKTOP_PARENT_PID", std::process::id().to_string());
    let plugin = root.join("node_modules").join("dsh-mobile-plugin");
    if plugin.exists() {
        command.env("DSH_DESKTOP_PACKAGE", &plugin);
    }
    #[cfg(windows)]
    quiet_core_command(&mut command);
    command
        .spawn()
        .map_err(|error| format!("启动开发期核心失败: {error}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(CoreProcess(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![core_running])
        .setup(|app| {
            match spawn_core(app) {
                Ok(child) => {
                    if let Ok(mut guard) = app.state::<CoreProcess>().0.lock() {
                        *guard = Some(child);
                    }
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
            let taken = control.0.lock().ok().and_then(|mut guard| guard.take());
            if let Some(mut child) = taken {
                stop_core(&mut child);
            }
        }
    });
}
