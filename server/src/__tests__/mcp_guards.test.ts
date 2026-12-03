import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clearDestructiveConfirmations,
  consumeDestructiveConfirmation,
  DESTRUCTIVE_CONFIRMATION_TTL_MS,
  isLegacyPrivatePath,
  issueDestructiveConfirmation,
  validateToolArguments,
} from '../mcpGuards.js';

describe('SEC-12 MCP guards: schema validation and destructive confirmation tokens', () => {
  const schema = {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['list', 'remove'] },
      id: { type: 'integer', minimum: 1 },
      note: { type: 'string', maxLength: 4 },
      tags: { type: 'array', items: { type: 'string' } },
      any: {},
    },
    additionalProperties: false,
  };

  it('accepts valid arguments and drops null optionals', () => {
    const r = validateToolArguments(schema, { action: 'list', id: 3, note: null, any: [1, 'x'] });
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual(r.args, { action: 'list', id: 3, any: [1, 'x'] });
  });

  it('rejects wrong types, enums, ranges, lengths, unknown and missing arguments', () => {
    for (const bad of [
      { action: 'drop' },
      { action: 'list', id: 1.5 },
      { action: 'list', id: 0 },
      { action: 'list', id: '3' },
      { action: 'list', note: 'too long' },
      { action: 'list', tags: ['ok', 2] },
      { action: 'list', confirm: true },
      { id: 2 },
      [],
      'remove',
    ]) {
      const r = validateToolArguments(schema, bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
    }
  });

  it('issues single-use tokens bound to tool and arguments, with expiry', () => {
    clearDestructiveConfirmations();
    const params = { item_id: 'mov_1', scope: 'local' };
    const a = issueDestructiveConfirmation('tool_a', params, 1_000);
    assert.equal(consumeDestructiveConfirmation('tool_a', { scope: 'local', item_id: 'mov_1' }, a.token, 2_000), 'ok');
    assert.equal(consumeDestructiveConfirmation('tool_a', params, a.token, 2_000), 'unknown', 'tokens are single-use');

    const b = issueDestructiveConfirmation('tool_a', params, 1_000);
    assert.equal(consumeDestructiveConfirmation('tool_a', { ...params, scope: 'mesh' }, b.token, 2_000), 'mismatch');
    assert.equal(consumeDestructiveConfirmation('tool_a', params, b.token, 2_000), 'unknown', 'a mismatched token is burnt');

    const c = issueDestructiveConfirmation('tool_a', params, 1_000);
    assert.equal(consumeDestructiveConfirmation('tool_b', params, c.token, 2_000), 'mismatch');

    const d = issueDestructiveConfirmation('tool_a', params, 1_000);
    assert.equal(consumeDestructiveConfirmation('tool_a', params, d.token, 1_000 + DESTRUCTIVE_CONFIRMATION_TTL_MS + 1), 'expired');

    assert.equal(consumeDestructiveConfirmation('tool_a', params, undefined), 'unknown');
    assert.equal(consumeDestructiveConfirmation('tool_a', params, 'confirm_guess'), 'unknown');
    assert.notEqual(issueDestructiveConfirmation('tool_a', params).token, issueDestructiveConfirmation('tool_a', params).token);
  });

  it('recognises legacy Private Mode download folders', () => {
    assert.equal(isLegacyPrivatePath('/srv/media/Whisparr/x'), true);
    assert.equal(isLegacyPrivatePath('C:\\Media\\whisparr'), true);
    assert.equal(isLegacyPrivatePath('/srv/media/WhisparrFans/x'), false);
    assert.equal(isLegacyPrivatePath('/srv/Downloads/tor'), false);
    assert.equal(isLegacyPrivatePath(undefined), false);
  });
});
