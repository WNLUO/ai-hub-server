'use strict';

// Codex 与 ACP 两层都要读完项目的全部分页和根目录，才能对齐本地工作区。
const path = require('node:path');

/** 外接盘可暂未挂载。按宿主平台识别绝对路径，保留目录名末尾的空格。 */
function projectRoot(input, pathModule = path) {
  if (typeof input !== 'string' || !input || input.includes('\0') || !pathModule.isAbsolute(input)) return '';
  if (input.split(/[\\/]+/).includes('..')) return '';
  return pathModule.resolve(input);
}

function isCompleteProjectList(projects, pathModule = path) {
  if (!Array.isArray(projects)) return false;
  const ids = new Set();
  for (const project of projects) {
    const id = typeof project?.id === 'string' ? project.id.trim() : '';
    if (!id || ids.has(id) || !Array.isArray(project.paths) || !project.paths.length
      || project.paths.some(root => !projectRoot(root, pathModule))) return false;
    ids.add(id);
  }
  return true;
}

function incomplete(page) {
  return !page || page.ok === false || page.error != null || page.derived === true
    || page.stale === true || page.partial === true || page.complete === false
    || (page.hasMore != null && typeof page.hasMore !== 'boolean');
}

/** Codex 的 session/list 在单次回包内附上独立读完的项目，分页会话的局部提示不能据以删除。 */
function projectsFromSessionPage(page, hasPreviousPage) {
  if (incomplete(page) || hasPreviousPage || page.hasMore === true || (page.nextCursor != null && page.nextCursor !== '')) return;
  if (isCompleteProjectList(page.projects)) return page.projects;
}

async function readProjectPages(request, projectsOf, pathModule = path) {
  const projects = [];
  const cursors = new Set();
  let cursor;
  for (;;) {
    const page = await request(cursor);
    const rows = projectsOf(page);
    if (incomplete(page) || !Array.isArray(rows)) throw new Error('项目清单不完整');
    for (const row of rows) projects.push(row);
    cursor = page.nextCursor;
    if (cursor == null || cursor === '') {
      if (page.hasMore === true) throw new Error('项目清单缺少下一页');
      break;
    }
    if (typeof cursor !== 'string' || !cursor.trim() || cursors.has(cursor)) throw new Error('项目清单游标无效');
    cursors.add(cursor);
  }
  if (!isCompleteProjectList(projects, pathModule)) throw new Error('项目清单身份或根目录无效');
  return projects;
}

module.exports = { isCompleteProjectList, projectRoot, projectsFromSessionPage, readProjectPages };
