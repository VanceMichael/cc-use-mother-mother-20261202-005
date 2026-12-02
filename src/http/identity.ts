import { createHash } from 'node:crypto';
import { ensure, fields, id, list, object, oneOf, string, unique } from '../contracts.ts';
import type { Actor, Role } from '../contracts.ts';

const roles: readonly Role[] = ['developer', 'reviewer', 'planner', 'offer', 'engineer', 'finance', 'commissioner'];
const allowedToken = /^[A-Za-z0-9._~-]+$/;

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export class Identities {
  private readonly actors: Map<string, Actor>;

  constructor(raw: unknown, demo: boolean) {
    const directory = object(raw, '人员名册');
    fields(directory, ['actors']);
    const entries = list(directory.actors, '人员清单', item => {
      const entry = object(item, '人员');
      fields(entry, ['id', 'role', 'organization', 'token']);
      const role = oneOf(entry.role, roles, '办理角色');
      const actor: Actor = { id: id(entry.id, '人员标识'), role };
      if (role === 'developer') {
        actor.organization = id(entry.organization, '开发商组织');
      } else {
        ensure(entry.organization === undefined, 400, 'UNEXPECTED_ORGANIZATION', '运营人员无需指定开发商组织');
      }
      const token = string(entry.token, '访问凭据', 256);
      ensure(allowedToken.test(token) && (demo || token.length >= 32), 400, 'INVALID_TOKEN',
        '访问凭据格式不正确，正式环境至少需要 32 个字符');
      return { actor, fingerprint: digest(token) };
    });
    unique(entries, item => item.actor.id, '人员标识');
    unique(entries, item => item.fingerprint, '人员凭据');
    ensure(entries.length > 0, 400, 'NO_ACTORS', '人员名册至少需要一名办理人');
    this.actors = new Map(entries.map(item => [item.fingerprint, item.actor]));
  }

  authenticate(header: string | undefined) {
    const token = header?.match(/^Bearer ([A-Za-z0-9._~-]{1,256})$/i)?.[1];
    const actor = token ? this.actors.get(digest(token)) : undefined;
    ensure(actor, 401, 'AUTH_REQUIRED', '请提供有效的 Bearer 凭据');
    return actor;
  }
}
