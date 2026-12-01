import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleSignedProjects } from './projects.js';

const source = {
  id: 'source',
  name: '原合同',
  status: 'won',
  createdAt: '2026-01-01 00:00:00',
};

function renewal(id, status, createdAt) {
  return {
    id,
    name: '续约',
    status,
    category: 'renew',
    sourceProjectId: source.id,
    createdAt,
  };
}

test('最新续约为 Lost 时，来源合同和 Lost 续约都不出现在已签列表', () => {
  const rows = visibleSignedProjects([
    source,
    renewal('renewal-lost', 'lost', '2026-02-01 00:00:00'),
  ]);
  assert.deepEqual(rows, []);
});

test('Lost 续约恢复跟进后，来源合同重新出现在已签列表', () => {
  const rows = visibleSignedProjects([
    source,
    renewal('renewal-active', 'active', '2026-02-01 00:00:00'),
  ]);
  assert.deepEqual(rows.map((project) => project.id), ['source']);
});

test('最新续约已赢单或在长期观察时，来源合同保持可见', () => {
  for (const status of ['won', 'watching']) {
    const rows = visibleSignedProjects([
      source,
      renewal(`renewal-${status}`, status, '2026-02-01 00:00:00'),
    ]);
    const expected = status === 'won' ? [`renewal-${status}`, 'source'] : ['source'];
    assert.deepEqual(rows.map((project) => project.id).sort(), expected.sort());
  }
});

test('存在多次续约时只看最新一条，避免历史 Lost 永久隐藏来源合同', () => {
  const rows = visibleSignedProjects([
    source,
    renewal('renewal-lost', 'lost', '2026-02-01 00:00:00'),
    renewal('renewal-active', 'active', '2026-03-01 00:00:00'),
  ]);
  assert.deepEqual(rows.map((project) => project.id), ['source']);

  const hidden = visibleSignedProjects([
    source,
    renewal('renewal-active', 'active', '2026-02-01 00:00:00'),
    renewal('renewal-lost', 'lost', '2026-03-01 00:00:00'),
  ]);
  assert.deepEqual(hidden, []);
});

test('其他已签项目和未赢单项目的列表规则不受影响', () => {
  const otherWon = { id: 'other-won', status: 'won', createdAt: '2026-01-01 00:00:00' };
  const otherActive = { id: 'other-active', status: 'active', createdAt: '2026-01-01 00:00:00' };
  const rows = visibleSignedProjects([
    source,
    otherWon,
    otherActive,
    renewal('renewal-lost', 'lost', '2026-02-01 00:00:00'),
  ]);
  assert.deepEqual(rows.map((project) => project.id), ['other-won']);
});
