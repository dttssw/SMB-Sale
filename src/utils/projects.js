function compareRecency(a, b) {
  const aKey = `${a.createdAt || ''}\0${a.id || ''}`;
  const bKey = `${b.createdAt || ''}\0${b.id || ''}`;
  return aKey.localeCompare(bKey);
}

/**
 * 已签列表保留合同记录，但最新续约已 Lost 时隐藏其来源合同。
 * 只影响展示，不修改项目状态、成交记录或客户统计。
 */
export function visibleSignedProjects(projects) {
  const latestRenewalBySource = new Map();

  for (const project of projects) {
    if (!project.sourceProjectId) continue;
    const current = latestRenewalBySource.get(project.sourceProjectId);
    if (!current || compareRecency(project, current) > 0) {
      latestRenewalBySource.set(project.sourceProjectId, project);
    }
  }

  return projects.filter(
    (project) =>
      project.status === 'won' && latestRenewalBySource.get(project.id)?.status !== 'lost'
  );
}
