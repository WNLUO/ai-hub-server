// 2026-12-28：macOS 开发期补设 Dock 应用图标，避免最小化后 Dock 里只剩一块白色默认图标。
// 2026-12-26：菜单栏托盘常驻、官方单实例插件、--hidden 静默启动；外壳版本与安装包路径经环境变量交给核心。
// 2026-12-25：常驻薄壳——只管窗口与核心进程生命周期；核心按数据目录指针启动，
// 换代后子进程自动重拉起并刷新窗口，外壳自身永不更新、不重启。
// 2026-12-25：窗口按 macOS 常规收口：标准标题栏、关窗只收起窗口、Dock 点回来、
// 中文菜单、窗口位置与大小记忆、单实例；核心输出落 core.log，崩溃重拉带退避。
// 2026-12-18：打包版优先用随包的 Node、core 和插件；开发期没有 resources 时回退到系统 node。
// 2026-12-16：退出先给核心发 SIGTERM 等它收尾，超时才强杀，避免留下孤儿进程。
// 2026-12-12：核心服务按相对路径启动，工作目录必须是 dsh-desktop 而不是 src-tauri；
// dev 与安装位置不同时可用 DSH_DESKTOP_CORE_CWD 显式指定。
use std::io::Write;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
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

/// 外壳自己的日志：核心的 stdout/stderr 和启动失败都写这里，Finder 启动时也查得到。
fn log_line(message: &str) {
    let dir = data_home();
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("core.log"))
    {
        let _ = writeln!(file, "{message}");
    }
}

fn window_state_path() -> PathBuf {
    data_home().join("window.json")
}

fn read_window_state() -> Option<(i32, i32, u32, u32)> {
    let raw = std::fs::read_to_string(window_state_path()).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let x = value.get("x")?.as_i64()? as i32;
    let y = value.get("y")?.as_i64()? as i32;
    let width = value.get("width")?.as_u64()? as u32;
    let height = value.get("height")?.as_u64()? as u32;
    if width < 320 || height < 240 {
        return None;
    }
    Some((x, y, width, height))
}

fn write_window_state(position: tauri::PhysicalPosition<i32>, size: tauri::PhysicalSize<u32>) {
    let value = serde_json::json!({
        "x": position.x,
        "y": position.y,
        "width": size.width,
        "height": size.height,
    });
    let dir = data_home();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(window_state_path(), value.to_string());
}

fn save_window_state<R: tauri::Runtime>(window: &tauri::Window<R>) {
    if let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) {
        write_window_state(position, size);
    }
}

fn save_webview_window_state<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    if let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) {
        write_window_state(position, size);
    }
}

/// 恢复上次的位置与大小；保存的坐标已经不在任何屏幕上时回到屏幕中央。
fn apply_window_state<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let Some((x, y, width, height)) = read_window_state() else {
        return;
    };
    let _ = window.set_size(tauri::PhysicalSize::new(width, height));
    let on_screen = window
        .available_monitors()
        .map(|monitors| {
            monitors.iter().any(|monitor| {
                let position = monitor.position();
                let size = monitor.size();
                x < position.x + size.width as i32
                    && x + width as i32 > position.x
                    && y < position.y + size.height as i32
                    && y + height as i32 > position.y
            })
        })
        .unwrap_or(false);
    if on_screen {
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    } else {
        let _ = window.center();
    }
}

fn show_main(handle: &tauri::AppHandle) {
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// 网络配置：先亮出窗口，再让前端切到设置页并触发它自己的展开逻辑。
fn open_settings(handle: &tauri::AppHandle) {
    show_main(handle);
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.eval(
            "window.location.hash = '#settings'; window.dispatchEvent(new Event('dsh-open-settings'));",
        );
    }
}

fn open_data_dir() {
    let dir = data_home();
    let _ = std::fs::create_dir_all(&dir);
    open_path(&dir);
}

fn open_path(path: &Path) {
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(path).spawn();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("explorer").arg(path).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(path).spawn();
    }
}

/// 菜单栏图标：22×22 的单色镂空图，macOS 下走模板图，跟随亮/暗菜单栏上色。
const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/tray.png");

/// 菜单栏常驻入口：关窗后服务继续跑，从这里能把窗口叫回来或退出。
fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open_window =
        MenuItem::with_id(app, "tray-show-window", "打开主窗口", true, None::<&str>)?;
    let settings =
        MenuItem::with_id(app, "tray-open-settings", "网络配置…", true, None::<&str>)?;
    let open_data =
        MenuItem::with_id(app, "tray-open-data", "打开数据目录", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出 AI-HUB Server", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&open_window, &settings, &separator, &open_data, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id("tray")
        .menu(&menu)
        .tooltip("AI-HUB Server")
        .show_menu_on_left_click(true);
    let icon = Image::from_bytes(TRAY_ICON_PNG)?;
    #[cfg(target_os = "macos")]
    {
        // 模板图只画 alpha，系统按亮/暗色自动上色。
        builder = builder.icon_templated(icon);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.icon(icon);
    }
    // 托盘挂在应用的资源表里，句柄丢掉图标也还在。
    builder.build(app)?;
    Ok(())
}

/// 中文菜单：macOS 上默认菜单是英文的，且没有「设置…」和打开数据目录的入口。
fn build_menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let about = PredefinedMenuItem::about(app, Some("关于 AI-HUB Server"), None)?;
    let settings = MenuItem::with_id(app, "open-settings", "网络配置…", true, Some("CmdOrCtrl+,"))?;
    let show_window =
        MenuItem::with_id(app, "show-window", "显示主窗口", true, Some("CmdOrCtrl+0"))?;
    let open_data =
        MenuItem::with_id(app, "open-data", "打开数据目录", true, None::<&str>)?;
    let app_sep_one = PredefinedMenuItem::separator(app)?;
    let app_sep_two = PredefinedMenuItem::separator(app)?;
    let app_sep_three = PredefinedMenuItem::separator(app)?;
    let app_sep_four = PredefinedMenuItem::separator(app)?;
    let services = PredefinedMenuItem::services(app, Some("服务"))?;
    let hide = PredefinedMenuItem::hide(app, Some("隐藏 AI-HUB Server"))?;
    let hide_others = PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?;
    let show_all = PredefinedMenuItem::show_all(app, Some("全部显示"))?;
    let quit = PredefinedMenuItem::quit(app, Some("退出 AI-HUB Server"))?;
    let app_menu = Submenu::with_items(
        app,
        "AI-HUB Server",
        true,
        &[
            &about,
            &app_sep_one,
            &settings,
            &show_window,
            &open_data,
            &app_sep_two,
            &services,
            &app_sep_three,
            &hide,
            &hide_others,
            &show_all,
            &app_sep_four,
            &quit,
        ],
    )?;

    let undo = PredefinedMenuItem::undo(app, Some("撤销"))?;
    let redo = PredefinedMenuItem::redo(app, Some("重做"))?;
    let edit_sep_one = PredefinedMenuItem::separator(app)?;
    let cut = PredefinedMenuItem::cut(app, Some("剪切"))?;
    let copy = PredefinedMenuItem::copy(app, Some("拷贝"))?;
    let paste = PredefinedMenuItem::paste(app, Some("粘贴"))?;
    let select_all = PredefinedMenuItem::select_all(app, Some("全选"))?;
    let edit_menu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[&undo, &redo, &edit_sep_one, &cut, &copy, &paste, &select_all],
    )?;

    let fullscreen = PredefinedMenuItem::fullscreen(app, Some("进入全屏幕"))?;
    let view_menu = Submenu::with_items(app, "显示", true, &[&fullscreen])?;

    let minimize = PredefinedMenuItem::minimize(app, Some("最小化"))?;
    let maximize = PredefinedMenuItem::maximize(app, Some("缩放"))?;
    let window_sep = PredefinedMenuItem::separator(app)?;
    let close = PredefinedMenuItem::close_window(app, Some("关闭窗口"))?;
    let window_menu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[&minimize, &maximize, &window_sep, &close],
    )?;

    Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu])
}

// 2026-12-28：校验版本化指针，清掉重装后残留的旧指针，避免新外壳仍启动旧界面。

/// 随包 Node 的文件名按平台不同：Windows 是可执行文件 node.exe，其它平台是 node。
#[cfg(windows)]
const NODE_BIN: &str = "node.exe";
#[cfg(not(windows))]
const NODE_BIN: &str = "node";

fn version_gt(a: &str, b: &str) -> bool {
    let nums = |s: &str| -> Vec<u64> {
        s.split('.')
            .map(|part| {
                part.chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse::<u64>()
                    .unwrap_or(0)
            })
            .collect()
    };
    let pa = nums(a);
    let pb = nums(b);
    for i in 0..3 {
        let x = *pa.get(i).unwrap_or(&0);
        let y = *pb.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

fn bundled_core_version(bundled: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(
        bundled.join("plugin").join("node_modules").join("dsh-mobile-plugin").join("package.json"),
    )
    .ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.get("version")?.as_str().map(str::to_string)
}

/// 指针指向当前生效的完整核心资源目录（node + core + dist + plugin）。
/// 重装新外壳时，旧指针可能仍指向上一版的版本目录；只有指针版本严格高于随包资源才继续用它，
/// 否则清掉旧指针，让新外壳自带的界面与核心生效。
fn pointer_resources(bundled: Option<&Path>) -> Option<PathBuf> {
    let pointer = data_home().join("current-resources.json");
    let raw = std::fs::read_to_string(&pointer).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let dir = PathBuf::from(value.get("dir")?.as_str()?);
    let valid = dir.join(NODE_BIN).exists()
        && dir.join("core").join("src").join("server.js").exists()
        && dir.join("dist").join("index.html").exists();
    if !valid {
        let _ = std::fs::remove_file(&pointer);
        return None;
    }
    let ptr_version = value.get("version").and_then(|v| v.as_str()).map(str::to_string).or_else(|| {
        let raw = std::fs::read_to_string(
            dir.join("plugin").join("node_modules").join("dsh-mobile-plugin").join("package.json"),
        )
        .ok()?;
        serde_json::from_str::<serde_json::Value>(&raw)
            .ok()?
            .get("version")?
            .as_str()
            .map(str::to_string)
    });
    if let (Some(ptr), Some(pkg)) = (ptr_version, bundled.and_then(bundled_core_version)) {
        if !version_gt(&ptr, &pkg) {
            let _ = std::fs::remove_file(&pointer);
            return None;
        }
    }
    Some(dir)
}

/// 核心的 stdout/stderr 统一落到数据目录；Windows 上再隐藏控制台黑窗。
fn configure_core_command(command: &mut Command) {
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
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

/// 安装形态的入口：macOS 是 .app 包本体，其它平台就是可执行文件。核心据此写登录自启。
fn installed_app_path() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    #[cfg(target_os = "macos")]
    {
        // .../AI-HUB Server.app/Contents/MacOS/dsh-desktop 往上三级就是 .app。
        if let Some(bundle) = exe.ancestors().nth(3) {
            if bundle.extension().is_some_and(|ext| ext == "app") {
                return bundle.to_path_buf();
            }
        }
    }
    exe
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
    // 开发模式的另一个分支不设这个变量，核心据此判断「开发模式不支持登录自启」。
    command.env("DSH_DESKTOP_APP_PATH", installed_app_path());
    let plugin = resources.join("plugin").join("node_modules").join("dsh-mobile-plugin");
    if plugin.exists() {
        command.env("DSH_DESKTOP_PACKAGE", &plugin);
    }
    configure_core_command(&mut command);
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

/// 起核心服务：安装版按数据目录指针/随包资源启动；开发构建只跑仓库里的 core——
/// 调试目录里那份资源是打包残留，用它会把窗口带到核心自带的静态页，看不到 Vite 的开发界面。
fn spawn_core(app: &tauri::AppHandle, pid: u32) -> Result<(Child, bool), String> {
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
    if !cfg!(debug_assertions) {
        if let Some(dir) = pointer_resources(bundled.as_deref())
            .or_else(|| bundled.clone().filter(|p| p.join(NODE_BIN).exists()))
        {
            return spawn_from_dir(&dir, pid).map(|child| (child, true));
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
    command.env("DSH_DESKTOP_PARENT_PID", pid.to_string());
    if let Some(bundled) = bundled {
        command.env("DSH_DESKTOP_RESOURCES", &bundled);
    }
    configure_core_command(&mut command);
    let plugin = root.join("..").join("dsh-mobile-plugin");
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

/// 核心反复起不来时别每 400ms 撞一次：1、2、4、8、16、30 秒退避。
fn restart_delay(failures: u32) -> Duration {
    let seconds = match failures {
        0 | 1 => 1,
        2 => 2,
        3 => 4,
        4 => 8,
        5 => 16,
        _ => 30,
    };
    Duration::from_secs(seconds)
}

/// 开机自启时带 --hidden：窗口建好就收起，只留托盘和核心。
fn launched_hidden() -> bool {
    std::env::args().skip(1).any(|arg| arg == "--hidden")
}

/// 开发期直接跑 target/debug 裸二进制，macOS Dock 有时只显示白色默认图标；
/// 窗口就绪后按随包 icns 再给 NSApplication 挂一次图标（正式 .app 自带图标，不需要）。
#[cfg(all(target_os = "macos", debug_assertions))]
fn apply_dev_dock_icon() {
    use std::ffi::{c_char, c_void};

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend(receiver: *mut c_void, selector: *mut c_void, ...) -> *mut c_void;
    }

    let Some(icon_path) = dev_root().map(|root| root.join("src-tauri/icons/icon.icns")) else {
        return;
    };
    let Ok(icon) = std::fs::read(icon_path) else {
        return;
    };
    unsafe {
        let data = objc_msgSend(
            objc_getClass(c"NSData".as_ptr()),
            sel_registerName(c"dataWithBytes:length:".as_ptr()),
            icon.as_ptr(),
            icon.len(),
        );
        if data.is_null() {
            return;
        }
        let image = objc_msgSend(
            objc_getClass(c"NSImage".as_ptr()),
            sel_registerName(c"alloc".as_ptr()),
        );
        let image = objc_msgSend(
            image,
            sel_registerName(c"initWithData:".as_ptr()),
            data,
        );
        if image.is_null() {
            return;
        }
        let app = objc_msgSend(
            objc_getClass(c"NSApplication".as_ptr()),
            sel_registerName(c"sharedApplication".as_ptr()),
        );
        objc_msgSend(
            app,
            sel_registerName(c"setApplicationIconImage:".as_ptr()),
            image,
        );
    }
}

#[cfg(not(all(target_os = "macos", debug_assertions)))]
fn apply_dev_dock_icon() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // 单实例插件必须第一个注册：第二个进程在跑 setup 之前就要被它接管。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_process::init())
        .manage(CoreProcess {
            child: Arc::new(Mutex::new(None)),
            shutting_down: Arc::new(AtomicBool::new(false)),
        })
        .invoke_handler(tauri::generate_handler![core_running])
        .on_menu_event(|app, event| match event.id().0.as_str() {
            "show-window" => show_main(app),
            "open-settings" => open_settings(app),
            "open-data" => open_data_dir(),
            // 托盘菜单的事件也走全局监听，按 id 前缀分开处理。
            "tray-show-window" => show_main(app),
            "tray-open-settings" => open_settings(app),
            "tray-open-data" => open_data_dir(),
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                save_window_state(window);
                #[cfg(target_os = "macos")]
                {
                    // macOS 的常规：关窗只收起窗口，服务继续跑；⌘Q 才退出。
                    api.prevent_close();
                    let _ = window.hide();
                }
                #[cfg(not(target_os = "macos"))]
                let _ = api;
            }
        })
        .setup(|app| {
            let menu = build_menu(app)?;
            app.set_menu(menu)?;

            // 写进父进程环境，核心子进程直接继承：核心写登录项、界面显示外壳版本都要用。
            std::env::set_var(
                "DSH_DESKTOP_SHELL_VERSION",
                app.package_info().version.to_string(),
            );

            if let Some(window) = app.get_webview_window("main") {
                apply_window_state(&window);
                if launched_hidden() {
                    let _ = window.hide();
                } else {
                    show_main(app.handle());
                }
            }
            apply_dev_dock_icon();

            if let Err(error) = build_tray(app) {
                log_line(&format!("托盘创建失败：{error}"));
            }

            let pid = std::process::id();
            let state = app.state::<CoreProcess>();
            match spawn_core(app.handle(), pid) {
                Ok((child, packed)) => {
                    if let Ok(mut guard) = state.child.lock() {
                        *guard = Some(child);
                    }
                    let handle = app.handle().clone();
                    let children = state.child.clone();
                    let shutting_down = state.shutting_down.clone();
                    std::thread::spawn(move || {
                        wait_and_reload(&handle, packed);
                        let mut last_spawn = Instant::now();
                        let mut failures = 0u32;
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
                                if last_spawn.elapsed() > Duration::from_secs(30) {
                                    failures = 0;
                                }
                                failures = failures.saturating_add(1);
                                std::thread::sleep(restart_delay(failures));
                                match spawn_core(&handle, pid) {
                                    Ok((child, packed)) => {
                                        if let Ok(mut guard) = children.lock() {
                                            *guard = Some(child);
                                        }
                                        last_spawn = Instant::now();
                                        wait_and_reload(&handle, packed);
                                    }
                                    Err(error) => log_line(&format!("核心重拉失败：{error}")),
                                }
                                continue;
                            }
                            std::thread::sleep(Duration::from_millis(300));
                        }
                    });
                }
                Err(error) => log_line(&error),
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("启动 AI-HUB Server 失败");
    app.run(|app_handle, event| match event {
        tauri::RunEvent::Ready => apply_dev_dock_icon(),
        tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. } => {
            if let Some(window) = app_handle.get_webview_window("main") {
                save_webview_window_state(&window);
            }
            let control = app_handle.state::<CoreProcess>();
            control.shutting_down.store(true, Ordering::SeqCst);
            let taken = control.child.lock().ok().and_then(|mut guard| guard.take());
            if let Some(mut child) = taken {
                stop_core(&mut child);
            }
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { has_visible_windows, .. } => {
            if !has_visible_windows {
                show_main(app_handle);
            }
        }
        _ => {}
    });
}
