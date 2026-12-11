'use strict';

/**
 * 求职记录（扩展的自动投递结果回写）。
 *
 *   GET    /api/extension/application-records?status=applied
 *   POST   /api/extension/application-records
 *   GET    /api/extension/application-records/:id
 *   PUT    /api/extension/application-records/:id
 *   PATCH  /api/extension/application-records/:id
 *   DELETE /api/extension/application-records/:id
 *   GET    /api/extension/application-records/:id/events
 *   POST   /api/extension/application-records/:id/events
 *
 * 去重：同一 platform + externalRef 视为同一条记录；事件用 idempotencyKey 去重。
 */

const { randomUUID } = require('node:crypto');
const { HttpError, bad, json, missing, now, object, readBody } = require('./core');

const BASE = '/extension/application-records';
const STATUSES = new Set([
  'to_apply', 'preparing', 'applied', 'interviewing', 'interview', 'offer', 'accepted',
  'rejected', 'withdrawn', 'archived',
]);
const EVENT_TYPES = new Set(['applied', 'message_sent', 'interview', 'offer', 'rejected', 'note']);
const has = (value, key) => Object.hasOwn(value, key);
const owns = (entry, user) => entry.ownerId === user.id;

function textField(value, name, max, { multiline = false, required = false } = {}) {
  if (value == null && !required) return null;
  if (typeof value !== 'string') throw bad(`${name} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed && required) throw bad(`${name} 不能为空`);
  if (trimmed.length > max) throw bad(`${name} 不能超过 ${max} 个字符`);
  const controls = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (controls.test(trimmed)) throw bad(`${name} 含有无效字符`);
  return trimmed || null;
}

function statusField(value, name = 'status') {
  if (!STATUSES.has(value)) throw bad(`${name} 不是支持的求职状态`);
  return value;
}

function editableFields(body, creating) {
  const out = {};
  for (const key of ['titleLabel', 'companyLabel']) {
    if (creating || has(body, key)) out[key] = textField(body[key], key, 200, { required: true });
  }
  for (const key of ['cityLabel', 'salaryLabel', 'sourceLabel', 'selectedResumeId', 'notesLabel']) {
    if (has(body, key)) out[key] = textField(body[key], key, 256);
  }
  if (has(body, 'notes')) out.notes = textField(body.notes, 'notes', 4000, { multiline: true });
  if (has(body, 'status')) out.status = statusField(body.status);
  return out;
}

function publicRecord(record, { includeEvents = true } = {}) {
  const { ownerId, events, ...rest } = record;
  return includeEvents ? { ...rest, events } : rest;
}

function findRecord(state, id, user) {
  const record = state.records.find(entry => entry.id === id && owns(entry, user));
  if (!record) throw missing('求职记录不存在');
  return record;
}

function createdRecord(body, user) {
  const fields = editableFields(body, true);
  const platform = textField(body.platform, 'platform', 48) || 'manual';
  if (!/^[a-zA-Z0-9._-]+$/.test(platform)) throw bad('platform 仅支持字母、数字及 ._-');
  const externalRef = textField(body.externalRef, 'externalRef', 256);
  const sourceAction = textField(body.sourceAction, 'sourceAction', 60);
  const sourceType = textField(body.sourceType, 'sourceType', 60) ?? 'manual';
  const time = now();
  return {
    id: randomUUID(),
    ownerId: user.id,
    platform,
    externalRef,
    sourceAction,
    sourceType,
    ...fields,
    status: fields.status ?? 'to_apply',
    createdAt: time,
    updatedAt: time,
    events: [],
  };
}

function eventBody(body) {
  if (!EVENT_TYPES.has(body.type)) throw bad('不支持的事件类型');
  const payload = {};
  if (has(body, 'payload')) {
    if (!object(body.payload)) throw bad('payload 必须是对象');
    for (const key of ['channel', 'platform', 'sourceType', 'messageKind', 'resumeId', 'jobKey', 'bossName']) {
      if (has(body.payload, key)) payload[key] = textField(body.payload[key], `payload.${key}`, 256);
    }
  }
  const occurredAt = has(body, 'occurredAt') ? textField(body.occurredAt, 'occurredAt', 48) : null;
  const timestamp = occurredAt ? Date.parse(occurredAt) : Date.now();
  if (!Number.isFinite(timestamp) || timestamp > Date.now() + 86_400_000) throw bad('occurredAt 不是有效时间');
  const idempotencyKey = textField(body.idempotencyKey, 'idempotencyKey', 256);
  const statusAfter = has(body, 'statusAfter') ? statusField(body.statusAfter, 'statusAfter') : null;
  return {
    id: randomUUID(),
    type: body.type,
    payload,
    occurredAt: new Date(timestamp).toISOString(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(statusAfter ? { statusAfter } : {}),
  };
}

async function handleRecords({ req, res, path, store, url, user }) {
  const relative = path.startsWith('/api/') ? path.slice(4) : path;
  if (relative !== BASE && !relative.startsWith(`${BASE}/`)) return false;
  if (typeof user?.id !== 'string' || !user.id) throw new HttpError(401, 'AUTH_REQUIRED', '请先登录');
  const parts = relative === BASE ? [] : relative.slice(BASE.length + 1).split('/');
  if (parts.length > 2 || (parts.length === 2 && parts[1] !== 'events') || parts[0] === '') throw missing();
  let id;
  try {
    if (parts.length) id = decodeURIComponent(parts[0]);
  } catch {
    throw bad('记录 ID 格式无效');
  }
  const method = req.method;

  if (!id && method === 'GET') {
    const status = url?.searchParams?.get('status');
    if (status) statusField(status);
    const items = await store.read(state => state.records
      .filter(entry => owns(entry, user) && (!status || entry.status === status))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map(entry => publicRecord(entry, { includeEvents: false })));
    json(res, { items });
    return true;
  }
  if (!id && method === 'POST') {
    const candidate = createdRecord(await readBody(req, 'json', 64 * 1024), user);
    const result = await store.update(state => {
      const existing = candidate.externalRef && state.records.find(entry => owns(entry, user)
        && entry.platform === candidate.platform && entry.externalRef === candidate.externalRef);
      if (existing) {
        Object.assign(existing, {
          status: candidate.status || existing.status,
          cityLabel: candidate.cityLabel ?? existing.cityLabel,
          salaryLabel: candidate.salaryLabel ?? existing.salaryLabel,
          selectedResumeId: candidate.selectedResumeId ?? existing.selectedResumeId,
          updatedAt: now(),
        });
        return { record: existing, status: 200 };
      }
      state.records.push(candidate);
      return { record: candidate, status: 201 };
    });
    json(res, publicRecord(result.record), result.status);
    return true;
  }
  if (id && parts.length === 1) {
    if (method === 'GET') {
      json(res, publicRecord(await store.read(state => findRecord(state, id, user))));
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const fields = editableFields(await readBody(req, 'json', 64 * 1024), false);
      if (!Object.keys(fields).length) throw bad('没有可更新的求职记录字段');
      const entry = await store.update(state => {
        const current = findRecord(state, id, user);
        Object.assign(current, fields, { updatedAt: now() });
        return current;
      });
      json(res, publicRecord(entry));
      return true;
    }
    if (method === 'DELETE') {
      await store.update(state => {
        const current = findRecord(state, id, user);
        state.records.splice(state.records.indexOf(current), 1);
      });
      res.writeHead(204);
      res.end();
      return true;
    }
  }
  if (id && parts.length === 2) {
    if (method === 'GET') {
      json(res, { items: await store.read(state => findRecord(state, id, user).events) });
      return true;
    }
    if (method === 'POST') {
      const event = eventBody(await readBody(req, 'json', 32 * 1024));
      const result = await store.update(state => {
        const current = findRecord(state, id, user);
        const existing = event.idempotencyKey && current.events.find(item => item.idempotencyKey === event.idempotencyKey);
        if (existing) {
          if (existing.type !== event.type) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', '该幂等键已用于另一种事件');
          return { event: existing, status: 200 };
        }
        current.events.push(event);
        if (event.statusAfter) current.status = event.statusAfter;
        else if (['to_apply', 'preparing'].includes(current.status) && event.type === 'applied') current.status = 'applied';
        current.updatedAt = now();
        return { event, status: 201 };
      });
      json(res, result.event, result.status);
      return true;
    }
  }
  res.setHeader('Allow', !id || parts.length === 2 ? 'GET, POST' : 'GET, PUT, PATCH, DELETE');
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', '此方法不适用该记录路径');
}

module.exports = { handleRecords };
