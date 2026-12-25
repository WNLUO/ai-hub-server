'use strict';

// 2026-12-12：GET /api/host/capabilities 的只读门面。只报告注入进来的宿主能力，
// 不实现 shell、系统设置、任意文件写入，不启动外部命令，不读 app.asar。
// 每项能力只有拿到实例、且实例上至少有一个可用只读方法时才算接上；其余一律回
// 「后端还没接上」。get(name) 只放行 dsh-generation 真注入的那几个服务名，别的一律 null。
// 2026-12-13：桌面端补出只读目录浏览门面；插件会问但桌面端根本没有宿主的那些
// 服务名统一在 unavailableServices 里写明拒绝原因，不放宽 get 的放行面。
// 2026-12-13：定时任务与语音合成改成可选注入——真装上了就从 unavailableServices 里摘掉，
// 没装上仍写原原因。两者都不进白名单，get/setService 的拒绝面一点不放宽。

const CAPABILITY_NAMES = Object.freeze(['images', 'models', 'plugins', 'workspaces']);

const SERVICE_WHITELIST = Object.freeze([
  'workspaceRegistry',
  'typertGateway',
  'llm',
  'desktopImageStore',
  'directoryPicker',
]);

// 插件会索要、但桌面端并没有对应宿主服务的名字；只解释为什么不给，不造空壳顶替。
const REJECTED_SERVICES = Object.freeze({
  schedule: '桌面端没有计划/定时任务宿主服务，手机侧不应据此排程',
  agentTeams: '桌面端没有智能体团队运行时，会话团队能力不可用',
  textToSpeech: '桌面端只有语音转写，没有语音合成服务',
  permissionPresets: '桌面端没有权限预设目录，权限由配对凭据子集决定',
  profileContext: '桌面端换代由核心服务单例承担，不向手机暴露包管理器',
  dshMobilePluginRuntime: '桌面端插件运行时不向手机暴露扩展注册与自我更新',
  sessionController: '桌面端会话经 ACP 网关访问，没有可直查的 sessionController',
  sessionPersistence: '桌面端会话落盘由核心历史存储承担，不暴露 sessionPersistence',
  registry: '桌面端没有可暴露给手机的插件 registry 服务',
});

// 判定「可用」只看这些只读名字；register/write/remove 之类即使存在也不算数。
const GENERIC_READ_METHODS = Object.freeze(['status', 'list', 'get', 'read', 'describe', 'info', 'snapshot']);
const CAPABILITY_READ_METHODS = Object.freeze({
  images: Object.freeze(['readImage', 'getImage', 'image', 'images', 'has', 'exists']),
  models: Object.freeze(['providers', 'models', 'sessionModels', 'capabilities']),
  plugins: Object.freeze(['inventory', 'installed', 'plugins', 'pluginList']),
  workspaces: Object.freeze(['roots', 'byId', 'archivedSessionIds', 'pinnedSessionIds']),
});

const UNAVAILABLE_REASONS = Object.freeze({
  images: '后端还没接上：图片存储没有可用的只读接口',
  models: '后端还没接上：模型目录没有可用的只读接口',
  plugins: '后端还没接上：插件清单没有可用的只读接口',
  workspaces: '后端还没接上：工作区登记没有可用的只读接口',
});

function hasReadMethod(instance, capability) {
  if (!instance || (typeof instance !== 'object' && typeof instance !== 'function')) return false;
  const names = [...GENERIC_READ_METHODS, ...(CAPABILITY_READ_METHODS[capability] || [])];
  for (const name of names) {
    try {
      if (typeof instance[name] === 'function') return true;
    } catch {
      // 注入体的 getter 抛错就当这个只读方法不可用，status() 不许抛。
    }
  }
  return false;
}

function createHostCapabilities({
  workspaceRegistry = null,
  modelCatalog = null,
  pluginInventory = null,
  imageStore = null,
  typertGateway = null,
  llm = null,
  directoryPicker = null,
  schedule = null,
  textToSpeech = null,
} = {}) {
  const capabilities = {
    images: imageStore,
    models: modelCatalog,
    plugins: pluginInventory,
    workspaces: workspaceRegistry,
  };
  const services = {
    workspaceRegistry,
    typertGateway,
    llm,
    desktopImageStore: imageStore,
    directoryPicker,
  };
  // 可选服务只在状态表里说话；插件是通过 dsh-generation 的 services 兜底拿它们，
  // 这里不给 get/setService 放行，老守卫对 schedule / textToSpeech 的拒绝仍然成立。
  const optionalServices = { schedule, textToSpeech };

  function textToSpeechAvailable(service) {
    if (!service || (typeof service !== 'object' && typeof service !== 'function')) return false;
    if (typeof service.resolve === 'function' && typeof service.synthesize === 'function') return true;
    let snapshot = null;
    try {
      if (typeof service.snapshot === 'function') snapshot = service.snapshot();
      else if (typeof service.status === 'function') snapshot = service.status();
    } catch { /* 能力探测抛错就按没有处理 */ }
    return Boolean(snapshot && snapshot.available === true);
  }

  function status() {
    const connected = {};
    const unavailable = {};
    for (const name of CAPABILITY_NAMES) {
      if (hasReadMethod(capabilities[name], name)) {
        connected[name] = true;
      } else {
        connected[name] = false;
        unavailable[name] = UNAVAILABLE_REASONS[name];
      }
    }
    // 能力表那四项保持原样；插件索要的宿主服务单独列一份，说清哪几项为什么接不到。
    const unavailableServices = { ...REJECTED_SERVICES };
    if (hasReadMethod(optionalServices.schedule, 'schedule')) delete unavailableServices.schedule;
    if (textToSpeechAvailable(optionalServices.textToSpeech)) delete unavailableServices.textToSpeech;
    if (!hasReadMethod(services.directoryPicker, 'directoryPicker')) {
      unavailableServices.directoryPicker = '后端还没接上：没有已登记的只读目录浏览服务';
    }
    return {
      ok: true,
      capabilities: connected,
      unavailable,
      unavailableServices,
      hostInfo: { platform: process.platform, arch: process.arch },
    };
  }

  function get(name) {
    if (!SERVICE_WHITELIST.includes(name)) return null;
    const instance = services[name];
    return instance == null ? null : instance;
  }

  /** 换代时刷新跨代复用的门面所指实例；白名单外的名字一律不收。 */
  function setService(name, instance) {
    if (!SERVICE_WHITELIST.includes(name)) return false;
    services[name] = instance;
    return true;
  }

  return { status, get, setService };
}

// server.js 的延迟装载会找 mod.create()；没注入 deps 时也能给出完整的不可用状态。
const create = createHostCapabilities;

module.exports = { createHostCapabilities, create, CAPABILITY_NAMES, REJECTED_SERVICES };
