'use strict';

// 2026-12-12：桌面端只读模型目录。数据只来自 configPath 指向的本机 JSON，
// 文件缺失或坏掉一律回空目录（routable:false），不编造任何 provider / model id。
// 只读：不写系统设置、不选模型、不实现 settings.mutate；acp 只用来读 capabilities。
// 配置格式：{ revision?, providers:[{provider,id?,displayName,name?,active}],
//   models:[{id|provider,name|displayName,models:[{id,name,reasoningEfforts?}]}],
//   defaultModel?, routable?, routableProviders?, failures? }。
// 2026-12-13：补 save/update 写入口——只写注入时给的 configPath，整份校验形状后同目录
// 临时文件 + rename 原子落盘；读取三接口与 capabilities 的语义保持不变，写完刷新同一份快照。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function effortIds(value) {
  const ids = Array.isArray(value)
    ? value
    : (value && typeof value === 'object' ? Object.keys(value) : []);
  return ids.filter((id) => typeof id === 'string' && id !== '').slice(0, 32);
}

function readConfig(configPath) {
  if (typeof configPath !== 'string' || configPath === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function invalid(message) {
  const error = new Error(message);
  error.code = 'model-catalog-invalid';
  return error;
}

/** 写入前的整份校验：拒绝静默丢条目，坏形状一分钱都不落盘。 */
function normalizeForWrite(next) {
  if (!next || typeof next !== 'object' || Array.isArray(next)) throw invalid('配置必须是对象');

  const list = (value, field, normalize, max) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw invalid(`${field} 必须是数组`);
    const result = value.map(normalize).filter(Boolean);
    if (result.length !== value.length) throw invalid(`${field} 里有缺 id 的条目`);
    if (result.length > max) throw invalid(`${field} 条目数超过 ${max}`);
    return result;
  };

  const providers = list(next.providers, 'providers', normalizeProvider, 200);
  const groups = list(
    next.models === undefined ? next.groups : next.models,
    'models',
    (item) => {
      const group = normalizeGroup(item);
      if (!group) return null;
      const raw = Array.isArray(item.models) ? item.models : [];
      if (group.models.length !== raw.length) throw invalid('模型分组里有缺 id 的模型');
      return group;
    },
    200,
  );

  if (next.revision !== undefined && typeof next.revision !== 'number' && typeof next.revision !== 'string') {
    throw invalid('revision 必须是数字或字符串');
  }
  if (next.routable !== undefined && typeof next.routable !== 'boolean') throw invalid('routable 必须是布尔值');
  if (next.routableProviders !== undefined && !Array.isArray(next.routableProviders)) {
    throw invalid('routableProviders 必须是数组');
  }
  if (next.failures !== undefined && !Array.isArray(next.failures)) throw invalid('failures 必须是数组');

  const defaultModel = next.defaultModel === undefined ? null : normalizeSelection(next.defaultModel);
  if (next.defaultModel !== undefined && !defaultModel) throw invalid('defaultModel 必须有 provider 与 model');

  return {
    ...(next.revision === undefined ? {} : { revision: next.revision }),
    providers,
    models: groups,
    ...(defaultModel ? { defaultModel } : {}),
    routable: next.routable === true,
    routableProviders: Array.isArray(next.routableProviders)
      ? [...new Set(next.routableProviders.map(text).filter(Boolean))] : [],
    failures: Array.isArray(next.failures)
      ? next.failures.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => ({ ...item })) : [],
  };
}

/** 同目录临时文件 + rename：写一半失败不会留下半个可解析的目录文件。 */
function writeAtomic(configPath, value) {
  const tmp = `${configPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, configPath);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能还没生成 */ }
    throw new Error('写入模型目录失败');
  }
}

function normalizeProvider(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const provider = text(item.provider) || text(item.id);
  if (!provider) return null;
  const displayName = text(item.displayName) || text(item.name) || provider;
  return { provider, displayName, active: item.active === true };
}

function normalizeModel(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const id = text(item.id);
  if (!id) return null;
  const name = text(item.name) || id;
  const efforts = effortIds(item.reasoningEfforts);
  return { id, name, ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}) };
}

function normalizeGroup(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const provider = text(item.provider) || text(item.id);
  if (!provider) return null;
  const displayName = text(item.displayName) || text(item.name) || provider;
  const models = (Array.isArray(item.models) ? item.models : [])
    .map(normalizeModel).filter(Boolean).slice(0, 256);
  return { provider, displayName, models };
}

function normalizeSelection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const provider = text(value.provider);
  const model = text(value.model);
  if (!provider || !model) return null;
  const effort = text(value.reasoningEffort);
  return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
}

/**
  * 桌面端模型目录工厂：读三接口 + 本机落盘的 save/update。
 *
 * 三份视图共享同一份目录快照：providers() 是提供方名单，models() 是带模型的
 * 分组，sessionModels(sessionId) 是给会话页的合并视图。sessionId 只占接口位置，
 * 不参与目录：只读快照不知道某个会话实际选了什么，current 恒为 null，
 * defaultModel 只在配置里确实有合法 provider/model 时才下发。
 */
function createModelCatalog({ configPath, acp = null } = {}) {
  let providers = [];
  let groups = [];
  let revisionField = {};
  let defaultModel = null;
  let routableProviders = [];
  let routable = false;
  let failures = [];

  function load(data) {
    providers = (Array.isArray(data?.providers) ? data.providers : [])
      .map(normalizeProvider).filter(Boolean);
    groups = (Array.isArray(data?.models) ? data.models
      : (Array.isArray(data?.groups) ? data.groups : []))
      .map(normalizeGroup).filter(Boolean);
    const revision = data && (typeof data.revision === 'number' || typeof data.revision === 'string')
      ? data.revision : undefined;
    revisionField = revision === undefined ? {} : { revision };
    defaultModel = normalizeSelection(data?.defaultModel);
    routableProviders = Array.isArray(data?.routableProviders)
      ? [...new Set(data.routableProviders.map(text).filter(Boolean))] : [];
    routable = typeof data?.routable === 'boolean' ? data.routable : false;
    failures = Array.isArray(data?.failures)
      ? data.failures.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => ({ ...item })) : [];
  }

  load(readConfig(configPath));

  /** 整份写入本机目录：路径只认注入时的 configPath，调用方传什么都改不了落点。 */
  function saveConfig(next) {
    if (typeof configPath !== 'string' || configPath === '') throw invalid('没有配置路径，不能写入模型目录');
    const normalized = normalizeForWrite(next);
    writeAtomic(configPath, normalized);
    load(normalized);
    return {
      ok: true,
      revision: revisionField.revision === undefined ? null : revisionField.revision,
      providers: providers.length,
      groups: groups.length,
    };
  }

  function cloneGroups() {
    return groups.map((group) => ({
      provider: group.provider,
      displayName: group.displayName,
      models: group.models.map((model) => ({ ...model })),
    }));
  }

  return {
    providers() {
      return { ok: true, providers: providers.map((provider) => ({ ...provider })), ...revisionField };
    },

    models() {
      return { ok: true, groups: cloneGroups(), ...revisionField };
    },

    sessionModels(sessionId) {
      // sessionId 只用于接口形状；目录与会话无关，不据此编造 current。
      void sessionId;
      return {
        ok: true,
        current: null,
        defaultModel: defaultModel ? { ...defaultModel } : null,
        routable,
        routableProviders: [...routableProviders],
        groups: cloneGroups(),
        failures: failures.map((item) => ({ ...item })),
      };
    },

    capabilities() {
      const caps = acp && (acp.agentCapabilities || acp.capabilities);
      if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return {};
      return { ...caps };
    },

    save: saveConfig,

    /** 以磁盘现状为基线做浅合并，再走和 save 同一条校验与原子落盘。 */
    update(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('更新内容必须是对象');
      const current = readConfig(configPath);
      return saveConfig({ ...(current || {}), ...patch });
    },
  };
}

module.exports = { createModelCatalog };
